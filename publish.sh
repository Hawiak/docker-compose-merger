#!/bin/bash
# NPM Publishing Script for docker-compose-merger

set -e

echo "=== Docker Compose Merger - NPM Publish ==="
echo

# Check if logged in to npm
if ! npm whoami > /dev/null 2>&1; then
  echo "❌ Not logged in to npm"
  echo "Please run: npm login"
  exit 1
fi

echo "✓ Logged in as: $(npm whoami)"
echo

# Check git status
if [[ -n $(git status -s) ]]; then
  echo "⚠️  Uncommitted changes detected"
  git status -s
  echo
  read -p "Continue anyway? (y/N) " -n 1 -r
  echo
  if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    exit 1
  fi
fi

# Current version
CURRENT_VERSION=$(node -p "require('./package.json').version")
echo "Current version: $CURRENT_VERSION"
echo

# Ask for version bump
echo "Select version bump type:"
echo "  1) patch (bug fixes)        - $CURRENT_VERSION → $(npm version patch --no-git-tag-version --dry-run 2>/dev/null || echo '?.?.?')"
echo "  2) minor (new features)     - $CURRENT_VERSION → $(npm version minor --no-git-tag-version --dry-run 2>/dev/null || echo '?.?.?')"
echo "  3) major (breaking changes) - $CURRENT_VERSION → $(npm version major --no-git-tag-version --dry-run 2>/dev/null || echo '?.?.?')"
echo "  4) Skip version bump (publish $CURRENT_VERSION as-is)"
echo

read -p "Enter choice (1-4): " choice

case $choice in
  1)
    npm version patch
    ;;
  2)
    npm version minor
    ;;
  3)
    npm version major
    ;;
  4)
    echo "Skipping version bump"
    ;;
  *)
    echo "Invalid choice"
    exit 1
    ;;
esac

NEW_VERSION=$(node -p "require('./package.json').version")
echo
echo "Publishing version: $NEW_VERSION"
echo

# Dry run to preview
echo "=== Dry run preview ==="
npm publish --dry-run
echo

# Confirm
read -p "Proceed with publish? (y/N) " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
  echo "Cancelled"
  exit 1
fi

# Publish
echo
echo "=== Publishing to npm ==="
npm publish

echo
echo "✅ Published successfully!"
echo
echo "Next steps:"
echo "  1. Push to GitHub: git push --follow-tags"
echo "  2. Create release on GitHub"
echo "  3. Test installation: npm install -g docker-compose-merger"
echo
