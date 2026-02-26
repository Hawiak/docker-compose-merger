# Quick Start Guide

## Installation

```bash
npm install -g
```

Or in the project directory:

```bash
npm link
```

## Basic Usage

### 1. Merge compose files

```bash
dc-merge config.yml
```

This generates:
- `docker-compose.merged.yml` - The merged compose file
- `docker-compose.mapping.yml` - Service mapping and provenance

### 2. Start services

```bash
docker compose -f docker-compose.merged.yml up -d
```

Or combine both steps:

```bash
dc-merge config.yml up -d
```

### 3. Check status

```bash
dc-merge config.yml ps
```

### 4. View logs

```bash
dc-merge config.yml logs -f
```

### 5. Stop services

```bash
dc-merge config.yml down
```

## Common Workflows

### Development Environment

```bash
# Start everything
dc-merge config.yml up -d

# Check what's running
dc-merge config.yml ps

# Follow logs for specific service
docker compose -f docker-compose.merged.yml logs -f app1

# Restart a service
docker compose -f docker-compose.merged.yml restart app1

# Stop everything
dc-merge config.yml down
```

### Updating Services

```bash
# Stop services
dc-merge config.yml down

# Update source compose files or config
# ... make changes ...

# Regenerate merge
dc-merge config.yml

# Start again
docker compose -f docker-compose.merged.yml up -d
```

### Clean Restart

```bash
# Stop and remove everything
docker compose -f docker-compose.merged.yml down -v

# Remove old containers and networks
docker container prune -f
docker network prune -f

# Regenerate and start
dc-merge config.yml up -d
```

## Configuration Template

Create a `config.yml` file:

```yaml
version: 1

# NEW: Merge projects together so services keep original names
merge:
  group_name:
    - project_1
    - project_2

projects:
  project_name:
    file: path/to/docker-compose.yml
    naming:
      strategy: suffix
      value: "1"

networks:
  merge:
    shared-network:
      - project_name.network_name

services:
  merge:
    service1:
      - project_a.service
      - project_b.service
  exclude:
    - project_name.test-service

overrides:
  services:
    project_name.service:
      image: custom-image:latest

remove:
  build: true
```

## Key Concepts

### Project-Level Merging (NEW!)

Merge entire compose files together so they can share service names:

```yaml
merge:
  app_stack:
    - api
    - database
```

**Benefits:**
- Services keep original names (`postgres`, `redis`, not `postgres1`, `redis1`)
- Dependencies work without modification (`depends_on: [postgres]`)
- Environment variables reference correct services (`DB_HOST: postgres`)
- Only renames when actual conflicts exist

**When to use:**
- Combining an app with its database
- Grouping related microservices
- Avoiding hostname changes in environment variables

## Troubleshooting

### Command not found

If `dc-merge` is not found after installation:

```bash
npm link
```

Or use directly:

```bash
node merge.js config.yml
```

### Services not starting

Check the merged file for syntax errors:

```bash
docker compose -f docker-compose.merged.yml config
```

### Port conflicts

Check the mapping file to see which ports were assigned:

```bash
cat docker-compose.mapping.yml
```

### Network issues

Verify networks were merged correctly:

```bash
grep -A5 "^networks:" docker-compose.merged.yml
```

## Getting Help

Show command help:

```bash
dc-merge
```

Check version:

```bash
npm list -g docker-compose-merger
```

View generated files:

```bash
ls -la docker-compose.*.yml
```

## Next Steps

- Read the full README.md for advanced configuration
- Check the example config.yml for real-world usage
- Review the generated mapping file to understand service transformations
