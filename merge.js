#!/usr/bin/env node
"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const yaml = __importStar(require("yaml"));
const child_process_1 = require("child_process");
// ============================================================
// LOAD CONFIG
// ============================================================
function loadConfig(configPath) {
    if (!fs.existsSync(configPath)) {
        throw new Error(`Config file not found: ${configPath}`);
    }
    const raw = fs.readFileSync(configPath, "utf8");
    let config;
    try {
        config = yaml.parse(raw);
    }
    catch (e) {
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
function loadComposeFiles(config, baseDir) {
    return Object.entries(config.projects).map(([name, projectConfig]) => {
        const filePath = path.resolve(baseDir, projectConfig.file);
        if (!fs.existsSync(filePath)) {
            throw new Error(`Compose file not found: ${filePath} (project "${name}")`);
        }
        const raw = fs.readFileSync(filePath, "utf8");
        let compose;
        try {
            compose = yaml.parse(raw);
        }
        catch (e) {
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
// NAMING
// ============================================================
/**
 * Applies a naming strategy to derive a new name from an original name.
 * Used uniformly for services, volumes, and networks.
 */
function applyNaming(projectName, originalName, naming) {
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
            throw new Error(`Unknown naming strategy: "${naming.strategy}"`);
    }
}
// ============================================================
// BUILD SERVICE MAPPING
// ============================================================
/**
 * Builds a flat map of "project.service" -> "renamedService".
 * This single source of truth is used throughout the merge.
 */
function buildServiceMapping(projects) {
    const mapping = {};
    for (const project of projects) {
        for (const serviceName of Object.keys(project.compose.services ?? {})) {
            const key = `${project.name}.${serviceName}`;
            mapping[key] = applyNaming(project.name, serviceName, project.config.naming);
        }
    }
    return mapping;
}
/** Builds a map of "project.volume" -> "renamedVolume". */
function buildVolumeMapping(projects) {
    const mapping = {};
    for (const project of projects) {
        for (const volumeName of Object.keys(project.compose.volumes ?? {})) {
            const key = `${project.name}.${volumeName}`;
            mapping[key] = applyNaming(project.name, volumeName, project.config.naming);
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
function rewriteContainerName(originalContainerName, renamedServiceName, projectName, naming) {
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
function rewriteDepends(dependsOn, projectName, serviceMapping) {
    const resolve = (dep) => serviceMapping[`${projectName}.${dep}`] ?? dep;
    if (Array.isArray(dependsOn)) {
        return dependsOn.map(resolve);
    }
    // Object / condition form
    const result = {};
    for (const [dep, cfg] of Object.entries(dependsOn)) {
        result[resolve(dep)] = cfg;
    }
    return result;
}
/** Parses a port spec string into its components. */
function parsePort(portSpec) {
    const parts = portSpec.split(":");
    let prefix;
    let hostStr;
    let containerStr;
    if (parts.length === 3) {
        // "127.0.0.1:8080:8080"
        [prefix, hostStr, containerStr] = parts;
    }
    else if (parts.length === 2) {
        // "8080:8080"
        [hostStr, containerStr] = parts;
    }
    else {
        // "8080" – expose without host binding
        hostStr = containerStr = parts[0];
    }
    const [containerPort, protocol] = containerStr.split("/");
    return {
        host: parseInt(hostStr, 10),
        container: parseInt(containerPort, 10),
        protocol,
        prefix,
    };
}
/** Formats a parsed port back into a string with a (possibly different) host port. */
function formatPort(parsed, assignedHost) {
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
function resolvePorts(ports, usedPorts) {
    const resolvedPorts = [];
    const portMapping = {};
    for (const portSpec of ports) {
        const parsed = parsePort(portSpec.toString());
        // Find the lowest unused host port >= requested
        let assignedHost = parsed.host;
        while (usedPorts.has(assignedHost)) {
            assignedHost++;
        }
        usedPorts.add(assignedHost);
        resolvedPorts.push(formatPort(parsed, assignedHost));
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
function mergeNetworks(config, projects) {
    const mergedNetworks = {};
    const networkAssignments = {};
    // Process explicitly shared network merges defined in config
    for (const [mergedName, sources] of Object.entries(config.networks?.merge ?? {})) {
        mergedNetworks[mergedName] = {};
        for (const source of Array.isArray(sources) ? sources : []) {
            // source is e.g. "dc1.default"
            networkAssignments[source] = mergedName;
        }
    }
    // Rename all remaining (non-shared) project networks to avoid collisions
    for (const project of projects) {
        for (const [networkName, networkConfig] of Object.entries(project.compose.networks ?? {})) {
            const key = `${project.name}.${networkName}`;
            if (!networkAssignments[key]) {
                const renamed = applyNaming(project.name, networkName, project.config.naming);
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
function mergeVolumes(projects, volumeMapping) {
    const merged = {};
    for (const project of projects) {
        for (const [volumeName, volumeConfig] of Object.entries(project.compose.volumes ?? {})) {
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
function rewriteServiceVolumes(volumes, volumeMapping, projectName) {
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
function rewriteServiceNetworks(networks, projectName, networkAssignments) {
    const resolve = (n) => networkAssignments[`${projectName}.${n}`] ?? n;
    if (Array.isArray(networks)) {
        return networks.map(resolve);
    }
    const result = {};
    for (const [networkName, networkConfig] of Object.entries(networks)) {
        result[resolve(networkName)] = networkConfig;
    }
    return result;
}
// ============================================================
// REWRITE ENVIRONMENT
// ============================================================
/** Returns true when `key` matches a glob-style pattern (only * is supported). */
function matchesPattern(pattern, key) {
    // Escape regex special chars, then replace * with .*
    const regex = new RegExp("^" +
        pattern
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*") +
        "$");
    return regex.test(key);
}
/**
 * Optionally rewrites environment variable values that happen to equal a
 * service name so they reference the renamed name instead.
 *
 * Example:  DB_HOST=db  →  DB_HOST=db1
 */
function rewriteEnvironment(environment, envConfig, serviceMapping, projectName) {
    if (!envConfig.rewriteServiceNames)
        return environment;
    // Build a map of original service name -> renamed name for this project only
    const localMap = {};
    for (const [key, renamed] of Object.entries(serviceMapping)) {
        const dotIdx = key.indexOf(".");
        const proj = key.slice(0, dotIdx);
        const svcName = key.slice(dotIdx + 1);
        if (proj === projectName) {
            localMap[svcName] = renamed;
        }
    }
    const patterns = envConfig.patterns ?? [];
    const shouldRewrite = (key) => patterns.length === 0 || patterns.some((p) => matchesPattern(p, key));
    const rewriteValue = (value) => localMap[value] ?? value;
    if (Array.isArray(environment)) {
        return environment.map((entry) => {
            const eqIdx = entry.indexOf("=");
            if (eqIdx === -1)
                return entry;
            const key = entry.slice(0, eqIdx);
            const val = entry.slice(eqIdx + 1);
            return shouldRewrite(key) ? `${key}=${rewriteValue(val)}` : entry;
        });
    }
    const result = {};
    for (const [key, value] of Object.entries(environment)) {
        result[key] = shouldRewrite(key) ? rewriteValue(value) : value;
    }
    return result;
}
// ============================================================
// REMOVE FIELDS
// ============================================================
/** Removes top-level service fields listed in the remove config (e.g. build). */
function removeFields(service, removeConfig) {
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
function deepMerge(target, source) {
    for (const [key, value] of Object.entries(source)) {
        if (value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            typeof target[key] === "object" &&
            target[key] !== null &&
            !Array.isArray(target[key])) {
            deepMerge(target[key], value);
        }
        else {
            target[key] = value;
        }
    }
}
/**
 * Applies per-service overrides from config AFTER the merge is complete.
 * Override keys use the "project.service" format, e.g. "dc1.app".
 */
function applyOverrides(mergedServices, overrides, serviceMapping) {
    if (!overrides?.services)
        return;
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
        deepMerge(service, overrideConfig);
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
function isRelativePath(p) {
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
function absolutizePaths(service, composeDir) {
    // --- build ---
    if (typeof service.build === "string") {
        if (isRelativePath(service.build)) {
            service.build = path.resolve(composeDir, service.build);
        }
    }
    else if (service.build && typeof service.build === "object") {
        const build = service.build;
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
        const resolveEnvPath = (p) => isRelativePath(p) ? path.resolve(composeDir, p) : p;
        if (typeof service.env_file === "string") {
            service.env_file = resolveEnvPath(service.env_file);
        }
        else if (Array.isArray(service.env_file)) {
            service.env_file = service.env_file.map((entry) => {
                if (typeof entry === "string")
                    return resolveEnvPath(entry);
                if (entry && typeof entry === "object") {
                    const e = entry;
                    if (typeof e.path === "string")
                        e.path = resolveEnvPath(e.path);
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
function renameService(originalService, serviceName, renamedServiceName, project, serviceMapping, volumeMapping, networkAssignments, usedPorts, config) {
    // Deep clone so we never mutate the parsed compose input
    const service = JSON.parse(JSON.stringify(originalService));
    let portMapping = {};
    // 0. Resolve relative paths to absolute using the compose file's directory.
    //    This makes the merged file work correctly from any working directory.
    absolutizePaths(service, project.dir);
    // 1. Remove unwanted fields (e.g. build sections)
    if (config.remove)
        removeFields(service, config.remove);
    // 2. Set / rewrite container_name
    service.container_name = rewriteContainerName(originalService.container_name, renamedServiceName, project.name, project.config.naming);
    // 3. Rewrite depends_on
    if (service.depends_on) {
        service.depends_on = rewriteDepends(service.depends_on, project.name, serviceMapping);
    }
    // 4. Resolve port conflicts
    if (service.ports?.length) {
        const result = resolvePorts(service.ports, usedPorts);
        service.ports = result.resolvedPorts;
        portMapping = result.portMapping;
    }
    // 5. Rewrite network references (or assign to shared default if none declared)
    if (service.networks) {
        service.networks = rewriteServiceNetworks(service.networks, project.name, networkAssignments);
    }
    else {
        // If this project's implicit default network is part of a shared merge,
        // add the service to that merged network explicitly.
        const defaultKey = `${project.name}.default`;
        if (networkAssignments[defaultKey]) {
            service.networks = [networkAssignments[defaultKey]];
        }
    }
    // 6. Rewrite named volume references
    if (service.volumes?.length) {
        service.volumes = rewriteServiceVolumes(service.volumes, volumeMapping, project.name);
    }
    // 7. Optionally rewrite environment variable values
    if (service.environment && config.environment) {
        service.environment = rewriteEnvironment(service.environment, config.environment, serviceMapping, project.name);
    }
    return { service, portMapping };
}
// ============================================================
// WRITE OUTPUT
// ============================================================
function writeOutput(mergedCompose, outputPath) {
    fs.writeFileSync(outputPath, yaml.stringify(mergedCompose), "utf8");
    console.log(`Written: ${outputPath}`);
}
function writeMappingFile(mappingFile, outputPath) {
    fs.writeFileSync(outputPath, yaml.stringify(mappingFile), "utf8");
    console.log(`Written: ${outputPath}`);
}
// ============================================================
// MAIN PIPELINE
// ============================================================
function runMerge(config, projects, outputDir) {
    // Build all name mappings upfront for consistent cross-references
    const serviceMapping = buildServiceMapping(projects);
    const volumeMapping = buildVolumeMapping(projects);
    const { mergedNetworks, networkAssignments } = mergeNetworks(config, projects);
    const mergedVolumes = mergeVolumes(projects, volumeMapping);
    // usedPorts tracks claimed host ports across all services (no global mutable
    // state – passed explicitly through the call chain)
    const usedPorts = new Set();
    // Outputs collected during service processing
    const mergedServices = {};
    const serviceMappingOutput = {};
    const portMappingOutput = {};
    // Process projects in declaration order → deterministic port assignment
    for (const project of projects) {
        for (const [serviceName, originalService] of Object.entries(project.compose.services ?? {})) {
            const sourceKey = `${project.name}.${serviceName}`;
            const renamedName = serviceMapping[sourceKey];
            const { service, portMapping } = renameService(originalService, serviceName, renamedName, project, serviceMapping, volumeMapping, networkAssignments, usedPorts, config);
            mergedServices[renamedName] = service;
            serviceMappingOutput[renamedName] = {
                source: sourceKey,
                originalName: serviceName,
                containerName: service.container_name,
            };
            if (Object.keys(portMapping).length > 0) {
                portMappingOutput[renamedName] = portMapping;
            }
        }
    }
    // Overrides are applied after all services are in place
    applyOverrides(mergedServices, config.overrides, serviceMapping);
    // Assemble the merged compose document
    const version = projects.find((p) => p.compose.version)?.compose.version ?? "3";
    const mergedCompose = {
        version,
        services: mergedServices,
    };
    if (Object.keys(mergedNetworks).length > 0)
        mergedCompose.networks = mergedNetworks;
    if (Object.keys(mergedVolumes).length > 0)
        mergedCompose.volumes = mergedVolumes;
    // Build mapping file sections
    const volumeMappingOutput = {};
    for (const [key, renamedVolume] of Object.entries(volumeMapping)) {
        volumeMappingOutput[renamedVolume] = { source: key };
    }
    const networkMappingOutput = {};
    for (const [mergedName, sources] of Object.entries(config.networks?.merge ?? {})) {
        networkMappingOutput[mergedName] = {
            sources: Array.isArray(sources) ? sources : [],
        };
    }
    const mappingFile = {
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
    writeMappingFile(mappingFile, path.join(outputDir, "docker-compose.mapping.yml"));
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
function runDockerCompose(mergedFilePath, command, defaultArgs, extraArgs) {
    const args = [
        "compose",
        "-f", mergedFilePath,
        command,
        ...defaultArgs,
        ...extraArgs,
    ];
    console.log(`\n> docker ${args.join(" ")}\n`);
    const result = (0, child_process_1.spawnSync)("docker", args, { stdio: "inherit" });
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
function main() {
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
    let config;
    let projects;
    try {
        config = loadConfig(configPath);
        projects = loadComposeFiles(config, configDir);
    }
    catch (e) {
        console.error(`Error: ${e.message}`);
        process.exit(1);
    }
    const mergedFilePath = path.join(configDir, "docker-compose.merged.yml");
    try {
        runMerge(config, projects, configDir);
    }
    catch (e) {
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
