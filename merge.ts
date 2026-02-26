#!/usr/bin/env node

/**
 * Docker Compose Merger
 *
 * Merges multiple Docker Compose files into a single deterministic compose file,
 * then optionally runs docker compose with the merged file.
 *
 * Usage:
 *   node merge.js <config.yml>                  – merge only
 *   node merge.js <config.yml> up               – merge + docker compose up (with config defaults)
 *   node merge.js <config.yml> up --build        – merge + run, extra flags appended after defaults
 *   node merge.js <config.yml> down
 *   node merge.js <config.yml> logs app1
 *
 * Outputs:
 *   docker-compose.merged.yml   – the merged compose file
 *   docker-compose.mapping.yml  – provenance / port mapping record
 */

import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { spawnSync } from "child_process";

// ============================================================
// TYPES
// ============================================================

interface NamingConfig {
  strategy: "suffix" | "prefix" | "project" | "template";
  value?: string;    // for 'suffix' and 'prefix'
  template?: string; // for 'template', e.g. "{project}-{service}"
}

interface ProjectConfig {
  file: string;
  naming: NamingConfig;
}

interface EnvironmentConfig {
  rewriteServiceNames?: boolean;
  patterns?: string[]; // glob-style patterns like "DB_HOST" or "*_HOST"
}

/**
 * Per-command run defaults.
 * Each key is a docker compose command (e.g. "up", "down", "logs").
 * The value is a list of default flags to prepend when that command is run.
 *
 * Example config:
 *   run:
 *     up:
 *       - "-d"
 *     logs:
 *       - "-f"
 *       - "--tail=100"
 */
type RunConfig = Record<string, string[]>;

interface Config {
  version: number;
  projects: Record<string, ProjectConfig>;
  // merge: groups of projects to merge together without renaming
  // e.g. merge: { app_stack: ["api", "database"], monitoring: ["prometheus", "grafana"] }
  merge?: Record<string, string[]>;
  networks?: {
    // merge: { <merged-network-name>: [source1, source2, ...] }
    // e.g. merge: { shared: ["dc1.default", "dc2.default"] }
    merge?: Record<string, string[]>;
  };
  services?: {
    // merge: { <merged-service-name>: [source1, source2, ...] }
    // e.g. merge: { kafka1: ["gvrn_intake.kafka", "gvrn_task_api.kafka"] }
    merge?: Record<string, string[]>;
    // exclude: list of services to skip (e.g. ["gvrn_intake.test-db", "gvrn_intake.newman"])
    exclude?: string[];
  };
  environment?: EnvironmentConfig;
  remove?: Record<string, boolean>; // e.g. { build: true }
  extends?: {
    // Adds networks to services before merge
    // e.g. "project.service": { networks: ["project.network"] }
    services?: Record<string, { networks?: string[] }>;
  };
  overrides?: {
    services?: Record<string, Record<string, unknown>>;
  };
  // Default flags to pass per docker compose command.
  // e.g. run: { up: ["-d"], logs: ["-f"] }
  run?: RunConfig;
}

// depends_on can be an array or a map with condition objects
type DependsOnMap = Record<string, { condition?: string }>;
type DependsOnValue = string[] | DependsOnMap;

interface ComposeService {
  container_name?: string;
  depends_on?: DependsOnValue;
  ports?: (string | number)[];
  networks?: string[] | Record<string, unknown>;
  volumes?: string[];
  environment?: Record<string, string> | string[];
  build?: unknown;
  [key: string]: unknown;
}

interface ComposeFile {
  version?: string;
  services?: Record<string, ComposeService>;
  networks?: Record<string, unknown>;
  volumes?: Record<string, unknown>;
}

interface LoadedProject {
  name: string;
  config: ProjectConfig;
  compose: ComposeFile;
  dir: string; // absolute path to the directory containing this compose file
}

// ---- Mapping output types ----

interface ServiceMappingEntry {
  source: string;        // "dc1.app"
  originalName: string;  // "app"
  containerName: string; // "app1"
}

interface PortMappingEntry {
  original: number;  // original host port requested
  container: number; // container-side port
}

interface MappingFile {
  version: number;
  services: Record<string, ServiceMappingEntry>;
  ports?: Record<string, Record<string, PortMappingEntry>>;
  volumes?: Record<string, { source: string }>;
  networks?: Record<string, { sources: string[] }>;
}

// ============================================================
// LOAD CONFIG
// ============================================================

function loadConfig(configPath: string): Config {
  if (!fs.existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const raw = fs.readFileSync(configPath, "utf8");
  let config: Config;
  try {
    config = yaml.parse(raw) as Config;
  } catch (e: any) {
    throw new Error(`Invalid YAML in config: ${e.message}`);
  }

  if (!config || typeof config !== "object") {
    throw new Error("Config file is empty or invalid");
  }
  if (!config.projects || typeof config.projects !== "object") {
    throw new Error('Config must contain a "projects" map');
  }

  return config;
}

// ============================================================
// LOAD COMPOSE FILES
// ============================================================

function loadComposeFiles(config: Config, baseDir: string): LoadedProject[] {
  return Object.entries(config.projects).map(([name, projectConfig]) => {
    const filePath = path.resolve(baseDir, projectConfig.file);

    if (!fs.existsSync(filePath)) {
      throw new Error(`Compose file not found: ${filePath} (project "${name}")`);
    }

    const raw = fs.readFileSync(filePath, "utf8");
    let compose: ComposeFile;
    try {
      compose = yaml.parse(raw) as ComposeFile;
    } catch (e: any) {
      throw new Error(`Invalid YAML in ${filePath}: ${e.message}`);
    }

    if (!compose || typeof compose !== "object") {
      throw new Error(`Empty or invalid compose file: ${filePath}`);
    }

    compose.services = compose.services ?? {};
    return { name, config: projectConfig, compose, dir: path.dirname(filePath) };
  });
}

// ============================================================
// APPLY EXTENDS
// ============================================================

/**
 * Applies extends configuration to services before the main merge.
 * This allows adding networks to services using "project.service" notation.
 * 
 * Example extends config:
 *   extends:
 *     services:
 *       gvrn_task_api.kafka:
 *         networks: ["gvrn_intake.shared-network"]
 */
function applyExtends(config: Config, projects: LoadedProject[]): void {
  if (!config.extends?.services) return;

  for (const [sourceKey, extensions] of Object.entries(config.extends.services)) {
    const [projectName, serviceName] = sourceKey.split(".");
    
    if (!projectName || !serviceName) {
      console.warn(`Warning: Invalid extends key "${sourceKey}" - must be "project.service"`);
      continue;
    }

    const project = projects.find((p) => p.name === projectName);
    if (!project) {
      console.warn(`Warning: Project "${projectName}" not found for extends key "${sourceKey}"`);
      continue;
    }

    const service = project.compose.services?.[serviceName];
    if (!service) {
      console.warn(`Warning: Service "${serviceName}" not found in project "${projectName}"`);
      continue;
    }

    // Apply network extensions
    if (extensions.networks) {
      if (!service.networks) {
        service.networks = [];
      }

      if (Array.isArray(service.networks)) {
        // Add networks to array, avoiding duplicates
        for (const network of extensions.networks) {
          // Extract just the network name (strip "project." prefix for local reference)
          const networkName = network.includes(".") ? network.split(".")[1] : network;
          if (!service.networks.includes(networkName)) {
            service.networks.push(networkName);
          }
        }
      } else {
        // service.networks is an object with aliases/config
        for (const network of extensions.networks) {
          const networkName = network.includes(".") ? network.split(".")[1] : network;
          if (!service.networks[networkName]) {
            service.networks[networkName] = {};
          }
        }
      }
    }
  }
}

// ============================================================
// NAMING
// ============================================================

/**
 * Applies a naming strategy to derive a new name from an original name.
 * Used uniformly for services, volumes, and networks.
 */
function applyNaming(
  projectName: string,
  originalName: string,
  naming: NamingConfig
): string {
  switch (naming.strategy) {
    case "suffix":
      // "app" + "1"  ->  "app1"
      return `${originalName}${naming.value ?? projectName}`;

    case "prefix":
      // "dc1_" + "app"  ->  "dc1_app"
      return `${naming.value ?? projectName}_${originalName}`;

    case "project":
      // "dc1" + "-" + "app"  ->  "dc1-app"
      return `${projectName}-${originalName}`;

    case "template": {
      // "{project}-{service}"  ->  "dc1-app"
      const tpl = naming.template ?? "{project}-{service}";
      return tpl
        .replace("{project}", projectName)
        .replace("{service}", originalName);
    }

    default:
      throw new Error(`Unknown naming strategy: "${(naming as any).strategy}"`);
  }
}

// ============================================================
// BUILD PROJECT GROUPS
// ============================================================

/**
 * Groups projects based on the merge configuration.
 * Projects in the same group share their services without renaming (except for conflicts).
 * Returns: Map of project name -> merged group name
 */
function buildProjectGroups(config: Config): Record<string, string> {
  const projectGroups: Record<string, string> = {};
  
  for (const [groupName, projectNames] of Object.entries(config.merge ?? {})) {
    for (const projectName of Array.isArray(projectNames) ? projectNames : []) {
      projectGroups[projectName] = groupName;
    }
  }
  
  return projectGroups;
}

/**
 * Collects all service names and their dependencies within a group of projects.
 * Used to determine which services need renaming to avoid conflicts.
 */
function collectGroupServices(
  projects: LoadedProject[],
  projectGroup: string,
  projectGroups: Record<string, string>
): {
  services: Set<string>; // service names in this group
  dependencies: Set<string>; // all depends_on references
} {
  const services = new Set<string>();
  const dependencies = new Set<string>();
  
  for (const project of projects) {
    if (projectGroups[project.name] !== projectGroup) continue;
    
    for (const [serviceName, service] of Object.entries(project.compose.services ?? {})) {
      services.add(serviceName);
      
      // Collect dependencies
      if (service.depends_on) {
        const deps = Array.isArray(service.depends_on) 
          ? service.depends_on 
          : Object.keys(service.depends_on);
        deps.forEach(dep => dependencies.add(dep));
      }
    }
  }
  
  return { services, dependencies };
}

// ============================================================
// BUILD SERVICE MAPPING
// ============================================================

/**
 * Builds a flat map of "project.service" -> "renamedService".
 * This single source of truth is used throughout the merge.
 * Handles:
 * 1. Project-level merges (groups of projects that share service names)
 * 2. Service-level merges (specific services that get merged)
 * 3. Conflict resolution (only rename when necessary)
 */
function buildServiceMapping(
  projects: LoadedProject[],
  config: Config
): Record<string, string> {
  const mapping: Record<string, string> = {};
  const projectGroups = buildProjectGroups(config);
  
  // Track service names across all projects to detect conflicts
  const serviceNameCounts: Record<string, string[]> = {}; // serviceName -> [project.service, ...]
  
  for (const project of projects) {
    for (const serviceName of Object.keys(project.compose.services ?? {})) {
      if (!serviceNameCounts[serviceName]) {
        serviceNameCounts[serviceName] = [];
      }
      serviceNameCounts[serviceName].push(`${project.name}.${serviceName}`);
    }
  }

  // First, process explicitly merged services (service-level merges)
  for (const [mergedName, sources] of Object.entries(
    config.services?.merge ?? {}
  )) {
    for (const source of Array.isArray(sources) ? sources : []) {
      // source is e.g. "gvrn_intake.kafka"
      mapping[source] = mergedName;
    }
  }

  // Then, process projects grouped together (project-level merges)
  const processedGroups = new Set<string>();
  for (const project of projects) {
    const groupName = projectGroups[project.name];
    
    if (groupName && !processedGroups.has(groupName)) {
      processedGroups.add(groupName);
      
      // Collect all services and dependencies in this group
      const { services, dependencies } = collectGroupServices(
        projects,
        groupName,
        projectGroups
      );
      
      // For services in merged projects:
      // - Keep original name if no conflict within the group
      // - Rename only if there's a conflict with another project outside the group
      for (const project of projects) {
        if (projectGroups[project.name] !== groupName) continue;
        
        for (const serviceName of Object.keys(project.compose.services ?? {})) {
          const key = `${project.name}.${serviceName}`;
          
          // Skip if already mapped (e.g., by service-level merge)
          if (mapping[key]) continue;
          
          // Count how many times this service name appears in the group
          const inGroupCount = serviceNameCounts[serviceName].filter(
            k => {
              const projName = k.split('.')[0];
              return projectGroups[projName] === groupName;
            }
          ).length;
          
          // If service appears multiple times in the same group, we need to rename for uniqueness
          if (inGroupCount > 1) {
            mapping[key] = applyNaming(project.name, serviceName, project.config.naming);
          } else {
            // Keep original name for services in merged project groups
            mapping[key] = serviceName;
          }
        }
      }
    }
  }

  // Finally, rename all remaining (non-merged) services from standalone projects
  for (const project of projects) {
    // Skip if project is part of a merged group (already handled above)
    if (projectGroups[project.name]) continue;
    
    for (const serviceName of Object.keys(project.compose.services ?? {})) {
      const key = `${project.name}.${serviceName}`;
      if (!mapping[key]) {
        // Check if this service name conflicts with any other project
        const conflicts = serviceNameCounts[serviceName].length > 1;
        
        if (conflicts) {
          // Rename to avoid conflict
          mapping[key] = applyNaming(project.name, serviceName, project.config.naming);
        } else {
          // No conflict, keep original name
          mapping[key] = serviceName;
        }
      }
    }
  }

  return mapping;
}

/** Builds a map of "project.volume" -> "renamedVolume". */
function buildVolumeMapping(
  projects: LoadedProject[],
  projectGroups: Record<string, string>
): Record<string, string> {
  const mapping: Record<string, string> = {};
  const volumeNameCounts: Record<string, string[]> = {};
  
  // Count volume name occurrences
  for (const project of projects) {
    for (const volumeName of Object.keys(project.compose.volumes ?? {})) {
      if (!volumeNameCounts[volumeName]) {
        volumeNameCounts[volumeName] = [];
      }
      volumeNameCounts[volumeName].push(`${project.name}.${volumeName}`);
    }
  }

  for (const project of projects) {
    for (const volumeName of Object.keys(project.compose.volumes ?? {})) {
      const key = `${project.name}.${volumeName}`;
      const groupName = projectGroups[project.name];
      
      // If in a merged group, keep original name unless there's a conflict within the group
      if (groupName) {
        const inGroupCount = volumeNameCounts[volumeName].filter(
          k => {
            const projName = k.split('.')[0];
            return projectGroups[projName] === groupName;
          }
        ).length;
        
        if (inGroupCount > 1) {
          mapping[key] = applyNaming(project.name, volumeName, project.config.naming);
        } else {
          mapping[key] = volumeName;
        }
      } else {
        // Standalone project: only rename if there's a conflict
        const conflicts = volumeNameCounts[volumeName].length > 1;
        mapping[key] = conflicts 
          ? applyNaming(project.name, volumeName, project.config.naming)
          : volumeName;
      }
    }
  }

  return mapping;
}

// ============================================================
// REWRITE CONTAINER NAME
// ============================================================

/**
 * Returns the container_name for a service after renaming.
 *   - If the service has a container_name, apply naming to it.
 *   - If not, use the already-renamed service name.
 */
function rewriteContainerName(
  originalContainerName: string | undefined,
  renamedServiceName: string,
  projectName: string,
  naming: NamingConfig
): string {
  if (originalContainerName) {
    return applyNaming(projectName, originalContainerName, naming);
  }
  return renamedServiceName;
}

// ============================================================
// REWRITE DEPENDS_ON
// ============================================================

/**
 * Rewrites depends_on references to use renamed service names.
 * Supports both the array form ["db"] and the map form { db: { condition: "..." } }.
 */
function rewriteDepends(
  dependsOn: DependsOnValue,
  projectName: string,
  serviceMapping: Record<string, string>
): DependsOnValue {
  const resolve = (dep: string) =>
    serviceMapping[`${projectName}.${dep}`] ?? dep;

  if (Array.isArray(dependsOn)) {
    return dependsOn.map(resolve);
  }

  // Object / condition form
  const result: DependsOnMap = {};
  for (const [dep, cfg] of Object.entries(dependsOn)) {
    result[resolve(dep)] = cfg;
  }
  return result;
}

// ============================================================
// RESOLVE PORTS
// ============================================================

interface ParsedPort {
  host: number;
  container: number;
  protocol?: string; // "tcp" | "udp"
  prefix?: string;   // IP prefix, e.g. "127.0.0.1"
}

/** Parses a port spec string into its components. */
function parsePort(portSpec: string): ParsedPort {
  // Handle environment variable interpolation: ${VAR:-default}:container
  // Don't split on colons inside ${}
  let parts: string[];
  if (portSpec.includes('${')) {
    // Find closing brace to avoid splitting inside env var
    const braceEnd = portSpec.indexOf('}');
    if (braceEnd !== -1) {
      const envPart = portSpec.substring(0, braceEnd + 1);
      const remaining = portSpec.substring(braceEnd + 1);
      if (remaining.startsWith(':')) {
        parts = [envPart, ...remaining.substring(1).split(':')];
      } else {
        parts = [envPart];
      }
    } else {
      parts = portSpec.split(":");
    }
  } else {
    parts = portSpec.split(":");
  }

  let prefix: string | undefined;
  let hostStr: string;
  let containerStr: string;

  if (parts.length === 3) {
    // "127.0.0.1:8080:8080"
    [prefix, hostStr, containerStr] = parts;
  } else if (parts.length === 2) {
    // "8080:8080" or "${VAR:-8080}:8080"
    [hostStr, containerStr] = parts;
  } else {
    // "8080" – expose without host binding
    hostStr = containerStr = parts[0];
  }

  const [containerPort, protocol] = containerStr.split("/");
  
  // If hostStr contains env var syntax, parse the default value for port resolution
  let hostPort = parseInt(hostStr, 10);
  if (isNaN(hostPort) && hostStr.includes('${')) {
    // Extract default from ${VAR:-default} syntax
    const match = hostStr.match(/\$\{[^:}]+(:-(\d+))?\}/);
    if (match && match[2]) {
      hostPort = parseInt(match[2], 10);
    } else {
      hostPort = 0; // Can't determine port
    }
  }

  return {
    host: hostPort,
    container: parseInt(containerPort, 10),
    protocol,
    prefix,
  };
}

/** Formats a parsed port back into a string with a (possibly different) host port. */
function formatPort(parsed: ParsedPort, assignedHost: number): string {
  const containerPart = parsed.protocol
    ? `${parsed.container}/${parsed.protocol}`
    : `${parsed.container}`;

  if (parsed.prefix) {
    return `${parsed.prefix}:${assignedHost}:${containerPart}`;
  }
  return `${assignedHost}:${containerPart}`;
}

/**
 * Resolves port conflicts by incrementing the host port until it's free.
 * Mutates usedPorts to claim the assigned ports.
 * Returns deterministic results because projects are processed in declaration order.
 */
function resolvePorts(
  ports: (string | number)[],
  usedPorts: Set<number>
): { resolvedPorts: string[]; portMapping: Record<string, PortMappingEntry> } {
  const resolvedPorts: string[] = [];
  const portMapping: Record<string, PortMappingEntry> = {};

  for (const portSpec of ports) {
    const portSpecStr = portSpec.toString();
    const parsed = parsePort(portSpecStr);

    // Find the lowest unused host port >= requested
    let assignedHost = parsed.host;
    while (usedPorts.has(assignedHost)) {
      assignedHost++;
    }
    usedPorts.add(assignedHost);

    // If port was reassigned OR original spec didn't contain env vars, format normally
    // Otherwise preserve the original spec with env var syntax
    if (assignedHost !== parsed.host || !portSpecStr.includes('${')) {
      resolvedPorts.push(formatPort(parsed, assignedHost));
    } else {
      // Preserve original spec with environment variable syntax
      resolvedPorts.push(portSpecStr);
    }

    portMapping[assignedHost.toString()] = {
      original: parsed.host,
      container: parsed.container,
    };
  }

  return { resolvedPorts, portMapping };
}

// ============================================================
// MERGE NETWORKS
// ============================================================

/**
 * Builds the top-level networks section for the merged compose file.
 * Also returns networkAssignments: "project.network" -> merged network name,
 * used when rewriting individual service network references.
 */
function mergeNetworks(
  config: Config,
  projects: LoadedProject[],
  projectGroups: Record<string, string>
): {
  mergedNetworks: Record<string, unknown>;
  networkAssignments: Record<string, string>;
} {
  const mergedNetworks: Record<string, unknown> = {};
  const networkAssignments: Record<string, string> = {};
  const networkNameCounts: Record<string, string[]> = {};
  
  // Count network name occurrences
  for (const project of projects) {
    for (const networkName of Object.keys(project.compose.networks ?? {})) {
      if (!networkNameCounts[networkName]) {
        networkNameCounts[networkName] = [];
      }
      networkNameCounts[networkName].push(`${project.name}.${networkName}`);
    }
  }

  // Process explicitly shared network merges defined in config
  for (const [mergedName, sources] of Object.entries(
    config.networks?.merge ?? {}
  )) {
    mergedNetworks[mergedName] = {};
    for (const source of Array.isArray(sources) ? sources : []) {
      // source is e.g. "dc1.default"
      networkAssignments[source] = mergedName;
    }
  }

  // Rename remaining networks, respecting project groups
  for (const project of projects) {
    for (const [networkName, networkConfig] of Object.entries(
      project.compose.networks ?? {}
    )) {
      const key = `${project.name}.${networkName}`;
      if (!networkAssignments[key]) {
        const groupName = projectGroups[project.name];
        
        let renamed: string;
        if (groupName) {
          // In a merged group: keep original name unless there's a conflict within the group
          const inGroupCount = networkNameCounts[networkName].filter(
            k => {
              const projName = k.split('.')[0];
              return projectGroups[projName] === groupName;
            }
          ).length;
          
          renamed = inGroupCount > 1 
            ? applyNaming(project.name, networkName, project.config.naming)
            : networkName;
        } else {
          // Standalone project: only rename if there's a conflict
          const conflicts = networkNameCounts[networkName].length > 1;
          renamed = conflicts 
            ? applyNaming(project.name, networkName, project.config.naming)
            : networkName;
        }
        
        networkAssignments[key] = renamed;
        mergedNetworks[renamed] = networkConfig ?? {};
      }
    }
  }

  return { mergedNetworks, networkAssignments };
}

// ============================================================
// MERGE VOLUMES
// ============================================================

/**
 * Builds the top-level volumes section, renaming all volumes to avoid collisions.
 */
function mergeVolumes(
  projects: LoadedProject[],
  volumeMapping: Record<string, string>
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};

  for (const project of projects) {
    for (const [volumeName, volumeConfig] of Object.entries(
      project.compose.volumes ?? {}
    )) {
      const renamedVolume = volumeMapping[`${project.name}.${volumeName}`];
      merged[renamedVolume] = volumeConfig ?? {};
    }
  }

  return merged;
}

// ============================================================
// REWRITE SERVICE VOLUMES
// ============================================================

/**
 * Rewrites named volume references in a service's volumes list.
 * Bind mounts (paths starting with . / ~) are left unchanged.
 */
function rewriteServiceVolumes(
  volumes: string[],
  volumeMapping: Record<string, string>,
  projectName: string
): string[] {
  return volumes.map((spec) => {
    const [volumeOrPath, ...rest] = spec.split(":");
    const renamedVolume = volumeMapping[`${projectName}.${volumeOrPath}`];
    if (renamedVolume) {
      return [renamedVolume, ...rest].join(":");
    }
    return spec;
  });
}

// ============================================================
// REWRITE SERVICE NETWORKS
// ============================================================

/**
 * Rewrites network references inside a service definition to their merged names.
 */
function rewriteServiceNetworks(
  networks: string[] | Record<string, unknown>,
  projectName: string,
  networkAssignments: Record<string, string>
): string[] | Record<string, unknown> {
  const resolve = (n: string) =>
    networkAssignments[`${projectName}.${n}`] ?? n;

  if (Array.isArray(networks)) {
    return networks.map(resolve);
  }

  const result: Record<string, unknown> = {};
  for (const [networkName, networkConfig] of Object.entries(networks)) {
    result[resolve(networkName)] = networkConfig;
  }
  return result;
}

// ============================================================
// REWRITE ENVIRONMENT
// ============================================================

/** Returns true when `key` matches a glob-style pattern (only * is supported). */
function matchesPattern(pattern: string, key: string): boolean {
  // Escape regex special chars, then replace * with .*
  const regex = new RegExp(
    "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*") +
      "$"
  );
  return regex.test(key);
}

/**
 * Optionally rewrites environment variable values that happen to equal a
 * service name so they reference the renamed name instead.
 *
 * Example:  DB_HOST=db  →  DB_HOST=db1
 */
function rewriteEnvironment(
  environment: Record<string, string> | string[],
  envConfig: EnvironmentConfig,
  serviceMapping: Record<string, string>,
  projectName: string
): Record<string, string> | string[] {
  if (!envConfig.rewriteServiceNames) return environment;

  // Build a map of original service name -> renamed name for this project only
  const localMap: Record<string, string> = {};
  for (const [key, renamed] of Object.entries(serviceMapping)) {
    const dotIdx = key.indexOf(".");
    const proj = key.slice(0, dotIdx);
    const svcName = key.slice(dotIdx + 1);
    if (proj === projectName) {
      localMap[svcName] = renamed;
    }
  }

  const patterns = envConfig.patterns ?? [];
  const shouldRewrite = (key: string) =>
    patterns.length === 0 || patterns.some((p) => matchesPattern(p, key));
  const rewriteValue = (value: string) => localMap[value] ?? value;

  if (Array.isArray(environment)) {
    return environment.map((entry) => {
      const eqIdx = entry.indexOf("=");
      if (eqIdx === -1) return entry;
      const key = entry.slice(0, eqIdx);
      const val = entry.slice(eqIdx + 1);
      return shouldRewrite(key) ? `${key}=${rewriteValue(val)}` : entry;
    });
  }

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    result[key] = shouldRewrite(key) ? rewriteValue(value) : value;
  }
  return result;
}

// ============================================================
// REMOVE FIELDS
// ============================================================

/** Removes top-level service fields listed in the remove config (e.g. build). */
function removeFields(
  service: ComposeService,
  removeConfig: Record<string, boolean>
): void {
  for (const [field, shouldRemove] of Object.entries(removeConfig)) {
    if (shouldRemove) {
      delete service[field];
    }
  }
}

// ============================================================
// APPLY OVERRIDES
// ============================================================

/** Deep-merges `source` into `target`, recursing into plain objects. */
function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>
): void {
  for (const [key, value] of Object.entries(source)) {
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof target[key] === "object" &&
      target[key] !== null &&
      !Array.isArray(target[key])
    ) {
      deepMerge(
        target[key] as Record<string, unknown>,
        value as Record<string, unknown>
      );
    } else {
      target[key] = value;
    }
  }
}

/**
 * Applies per-service overrides from config AFTER the merge is complete.
 * Override keys use the "project.service" format, e.g. "dc1.app".
 */
function applyOverrides(
  mergedServices: Record<string, ComposeService>,
  overrides: Config["overrides"],
  serviceMapping: Record<string, string>
): void {
  if (!overrides?.services) return;

  for (const [sourceKey, overrideConfig] of Object.entries(overrides.services)) {
    const renamedName = serviceMapping[sourceKey];
    if (!renamedName) {
      console.warn(`Warning: Override target "${sourceKey}" not found`);
      continue;
    }
    const service = mergedServices[renamedName];
    if (!service) {
      console.warn(`Warning: Service "${renamedName}" not found after merge`);
      continue;
    }
    deepMerge(service as Record<string, unknown>, overrideConfig);
  }
}

// ============================================================
// ABSOLUTIZE PATHS
// ============================================================

/**
 * Returns true for paths that are relative to the compose file location.
 * Docker treats paths starting with "." or ".." as relative.
 * Named volumes and absolute paths are left as-is.
 */
function isRelativePath(p: string): boolean {
  return p.startsWith("./") || p.startsWith("../") || p === "." || p === "..";
}

/**
 * Rewrites all relative file-system paths inside a service definition so they
 * are absolute. This is required when the merged compose file is written to a
 * different directory than the original compose file.
 *
 * Handles:
 *   - build (string shorthand or object with context / dockerfile)
 *   - volume bind-mounts (source part of "src:dest[:opts]")
 *   - env_file (string or array of strings / {path, required} objects)
 */
function absolutizePaths(service: ComposeService, composeDir: string): void {
  // --- build ---
  if (typeof service.build === "string") {
    if (isRelativePath(service.build)) {
      service.build = path.resolve(composeDir, service.build);
    }
  } else if (service.build && typeof service.build === "object") {
    const build = service.build as Record<string, unknown>;
    if (typeof build.context === "string" && isRelativePath(build.context)) {
      build.context = path.resolve(composeDir, build.context);
    }
    if (typeof build.dockerfile === "string" && isRelativePath(build.dockerfile)) {
      build.dockerfile = path.resolve(composeDir, build.dockerfile);
    }
  }

  // --- volume bind-mounts ---
  // Short syntax: "source:target" or "source:target:options"
  // Only rewrite when source looks like a relative path (starts with . or ..)
  // Named volumes (e.g. "myvolume:/data") are handled separately by rewriteServiceVolumes.
  if (service.volumes?.length) {
    service.volumes = service.volumes.map((spec) => {
      const parts = spec.split(":");
      const source = parts[0];
      if (parts.length >= 2 && isRelativePath(source)) {
        parts[0] = path.resolve(composeDir, source);
        return parts.join(":");
      }
      return spec;
    });
  }

  // --- env_file ---
  // Can be a string, an array of strings, or an array of {path, required} objects
  if (service.env_file !== undefined) {
    const resolveEnvPath = (p: string) =>
      isRelativePath(p) ? path.resolve(composeDir, p) : p;

    if (typeof service.env_file === "string") {
      service.env_file = resolveEnvPath(service.env_file);
    } else if (Array.isArray(service.env_file)) {
      service.env_file = (service.env_file as unknown[]).map((entry) => {
        if (typeof entry === "string") return resolveEnvPath(entry);
        if (entry && typeof entry === "object") {
          const e = entry as Record<string, unknown>;
          if (typeof e.path === "string") e.path = resolveEnvPath(e.path);
        }
        return entry;
      });
    }
  }
}

// ============================================================
// RENAME SERVICES  (per-service transform)
// ============================================================

/**
 * Applies all transformations to a single service and returns the result
 * along with its resolved port mapping.
 */
function renameService(
  originalService: ComposeService,
  serviceName: string,
  renamedServiceName: string,
  project: LoadedProject,
  serviceMapping: Record<string, string>,
  volumeMapping: Record<string, string>,
  networkAssignments: Record<string, string>,
  usedPorts: Set<number>,
  config: Config
): {
  service: ComposeService;
  portMapping: Record<string, PortMappingEntry>;
} {
  // Deep clone so we never mutate the parsed compose input
  const service: ComposeService = JSON.parse(JSON.stringify(originalService));
  let portMapping: Record<string, PortMappingEntry> = {};

  // 0. Resolve relative paths to absolute using the compose file's directory.
  //    This makes the merged file work correctly from any working directory.
  absolutizePaths(service, project.dir);

  // 1. Remove unwanted fields (e.g. build sections)
  if (config.remove) removeFields(service, config.remove);

  // 2. Set / rewrite container_name
  service.container_name = rewriteContainerName(
    originalService.container_name,
    renamedServiceName,
    project.name,
    project.config.naming
  );

  // 3. Rewrite depends_on
  if (service.depends_on) {
    service.depends_on = rewriteDepends(
      service.depends_on,
      project.name,
      serviceMapping
    );
  }

  // 4. Resolve port conflicts
  if (service.ports?.length) {
    const result = resolvePorts(service.ports, usedPorts);
    service.ports = result.resolvedPorts;
    portMapping = result.portMapping;
  }

  // 5. Rewrite network references (or assign to shared default if none declared)
  if (service.networks) {
    service.networks = rewriteServiceNetworks(
      service.networks,
      project.name,
      networkAssignments
    );
  } else {
    // If this project's implicit default network is part of a shared merge,
    // add the service to that merged network explicitly.
    const defaultKey = `${project.name}.default`;
    if (networkAssignments[defaultKey]) {
      service.networks = [networkAssignments[defaultKey]];
    }
  }

  // 6. Rewrite named volume references
  if (service.volumes?.length) {
    service.volumes = rewriteServiceVolumes(
      service.volumes,
      volumeMapping,
      project.name
    );
  }

  // 7. Optionally rewrite environment variable values
  if (service.environment && config.environment) {
    service.environment = rewriteEnvironment(
      service.environment,
      config.environment,
      serviceMapping,
      project.name
    );
  }

  // 8. Remove profiles so all services run by default
  // Services with profiles are opt-in only, so we remove them to make all services run without --profile
  if (service.profiles) {
    delete service.profiles;
  }

  return { service, portMapping };
}

// ============================================================
// WRITE OUTPUT
// ============================================================

function writeOutput(
  mergedCompose: Record<string, unknown>,
  outputPath: string
): void {
  fs.writeFileSync(outputPath, yaml.stringify(mergedCompose), "utf8");
  console.log(`Written: ${outputPath}`);
}

function writeMappingFile(mappingFile: MappingFile, outputPath: string): void {
  fs.writeFileSync(outputPath, yaml.stringify(mappingFile), "utf8");
  console.log(`Written: ${outputPath}`);
}

// ============================================================
// MAIN PIPELINE
// ============================================================

function runMerge(
  config: Config,
  projects: LoadedProject[],
  outputDir: string
): void {
  // Apply extends configuration before building mappings
  applyExtends(config, projects);

  // Build project groups for merged compose files
  const projectGroups = buildProjectGroups(config);

  // Build all name mappings upfront for consistent cross-references
  const serviceMapping = buildServiceMapping(projects, config);
  const volumeMapping = buildVolumeMapping(projects, projectGroups);
  const { mergedNetworks, networkAssignments } = mergeNetworks(config, projects, projectGroups);
  const mergedVolumes = mergeVolumes(projects, volumeMapping);

  // usedPorts tracks claimed host ports across all services (no global mutable
  // state – passed explicitly through the call chain)
  const usedPorts = new Set<number>();

  // Outputs collected during service processing
  const mergedServices: Record<string, ComposeService> = {};
  const serviceMappingOutput: Record<string, ServiceMappingEntry> = {};
  const portMappingOutput: Record<string, Record<string, PortMappingEntry>> = {};

  // Track which merged services we've already processed
  const processedMergedServices = new Set<string>();
  
  // Build set of excluded services
  const excludedServices = new Set<string>(config.services?.exclude ?? []);

  // Process projects in declaration order → deterministic port assignment
  for (const project of projects) {
    for (const [serviceName, originalService] of Object.entries(
      project.compose.services ?? {}
    )) {
      const sourceKey = `${project.name}.${serviceName}`;
      
      // Skip if this service is in the exclude list
      if (excludedServices.has(sourceKey)) {
        continue;
      }
      
      const renamedName = serviceMapping[sourceKey];

      // Skip if this service has already been processed as part of a merge
      if (processedMergedServices.has(renamedName)) {
        continue;
      }

      const { service, portMapping } = renameService(
        originalService,
        serviceName,
        renamedName,
        project,
        serviceMapping,
        volumeMapping,
        networkAssignments,
        usedPorts,
        config
      );

      mergedServices[renamedName] = service;

      // Mark this merged service name as processed
      processedMergedServices.add(renamedName);

      serviceMappingOutput[renamedName] = {
        source: sourceKey,
        originalName: serviceName,
        containerName: service.container_name!,
      };

      if (Object.keys(portMapping).length > 0) {
        portMappingOutput[renamedName] = portMapping;
      }
    }
  }

  // Overrides are applied after all services are in place
  applyOverrides(mergedServices, config.overrides, serviceMapping);

  // Assemble the merged compose document
  const version =
    projects.find((p) => p.compose.version)?.compose.version ?? "3";
  const mergedCompose: Record<string, unknown> = {
    version,
    services: mergedServices,
  };
  if (Object.keys(mergedNetworks).length > 0)
    mergedCompose.networks = mergedNetworks;
  if (Object.keys(mergedVolumes).length > 0)
    mergedCompose.volumes = mergedVolumes;

  // Build mapping file sections
  const volumeMappingOutput: Record<string, { source: string }> = {};
  for (const [key, renamedVolume] of Object.entries(volumeMapping)) {
    volumeMappingOutput[renamedVolume] = { source: key };
  }

  const networkMappingOutput: Record<string, { sources: string[] }> = {};
  for (const [mergedName, sources] of Object.entries(
    config.networks?.merge ?? {}
  )) {
    networkMappingOutput[mergedName] = {
      sources: Array.isArray(sources) ? sources : [],
    };
  }

  const mappingFile: MappingFile = {
    version: 1,
    services: serviceMappingOutput,
    ...(Object.keys(portMappingOutput).length > 0 && {
      ports: portMappingOutput,
    }),
    ...(Object.keys(volumeMappingOutput).length > 0 && {
      volumes: volumeMappingOutput,
    }),
    ...(Object.keys(networkMappingOutput).length > 0 && {
      networks: networkMappingOutput,
    }),
  };

  writeOutput(mergedCompose, path.join(outputDir, "docker-compose.merged.yml"));
  writeMappingFile(
    mappingFile,
    path.join(outputDir, "docker-compose.mapping.yml")
  );
}

// ============================================================
// RUN DOCKER COMPOSE
// ============================================================

/**
 * Runs `docker compose -f <mergedFile> <command> [defaultArgs] [extraArgs]`.
 *
 * - defaultArgs come from config.run[command] (e.g. ["-d"] for "up")
 * - extraArgs are any additional CLI args the user passed after the command
 *
 * stdio is inherited so all docker compose output streams directly to the terminal.
 */
function runDockerCompose(
  mergedFilePath: string,
  command: string,
  defaultArgs: string[],
  extraArgs: string[]
): void {
  const args = [
    "compose",
    "-f", mergedFilePath,
    command,
    ...defaultArgs,
    ...extraArgs,
  ];

  console.log(`\n> docker ${args.join(" ")}\n`);

  const result = spawnSync("docker", args, { stdio: "inherit" });

  if (result.error) {
    console.error(`Failed to run docker: ${result.error.message}`);
    process.exit(1);
  }

  // Mirror docker compose's exit code
  process.exit(result.status ?? 0);
}

// ============================================================
// ENTRY POINT
// ============================================================

function main(): void {
  const [, , configArg, command, ...extraArgs] = process.argv;
  if (!configArg) {
    console.error("Usage: node merge.js <config.yml> [command] [flags...]");
    console.error("  node merge.js config.yml          – merge only");
    console.error("  node merge.js config.yml up        – merge + docker compose up");
    console.error("  node merge.js config.yml up --build");
    process.exit(1);
  }

  const configPath = path.resolve(configArg);
  const configDir = path.dirname(configPath);

  let config: Config;
  let projects: LoadedProject[];

  try {
    config = loadConfig(configPath);
    projects = loadComposeFiles(config, configDir);
  } catch (e: any) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }

  const mergedFilePath = path.join(configDir, "docker-compose.merged.yml");

  try {
    runMerge(config, projects, configDir);
  } catch (e: any) {
    console.error(`Merge failed: ${e.message}`);
    process.exit(1);
  }

  // If a docker compose command was given, run it against the merged file
  if (command) {
    const defaultArgs = config.run?.[command] ?? [];
    runDockerCompose(mergedFilePath, command, defaultArgs, extraArgs);
  }
}

main();
