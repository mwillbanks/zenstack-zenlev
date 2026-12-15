#!/usr/bin/env bash
set -euo pipefail

base=$1
head=$2

package=false
website=false
templates=false
markdown=false
skills=false
release_candidate=false

all_checks() {
  package=true
  website=true
  templates=true
  markdown=true
  skills=true
}

report() {
  printf 'package=%s\nwebsite=%s\ntemplates=%s\nmarkdown=%s\nskills=%s\nrelease_candidate=%s\n' \
    "$package" "$website" "$templates" "$markdown" "$skills" "$release_candidate"
}

# Dispatches and pushes without a known base need full validation.
if [[ -z "$base" || "$base" =~ ^0+$ ]] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  all_checks
  release_candidate=true
  report
  exit 0
fi

# Disable rename detection so both the old and new path select their checks.
git diff --no-renames --name-only -z "$base" "$head" -- | {
  while IFS= read -r -d '' file; do
    case "$file" in
      website/content/docs/guides/_skills/*/scripts/*)
        skills=true
        package=true ;;
      website/content/docs/guides/_skills/*)
        skills=true ;;
      website/content/docs/guides/testing.mdx|website/content/docs/testing/*|website/content/docs/reference/rules/*|website/content/docs/reference/lint-rules.mdx|website/src/lib/rule-directory.ts|src/*)
        package=true
        website=true ;;
      package.json|bun.lock)
        skills=true
        website=true
        package=true ;;
      scripts/skills.ts|test/skills.test.ts|.gitignore)
        skills=true
        package=true ;;
      .github/ISSUE_TEMPLATE/*|.github/scripts/lint-issue-templates.ts)
        templates=true ;;
      .github/workflows/docs.yml|website/*)
        website=true ;;
      .github/workflows/ci.yml|.github/scripts/check-scope.sh)
        all_checks ;;
      .github/workflows/release.yml)
        package=true
        website=true
        skills=true ;;
      .release-please-manifest.json)
        release_candidate=true
        package=true ;;
      .github/workflows/*|.github/dependabot.yml|LICENSE|logo.svg|release-please-config.json)
        ;;
      test/*|scripts/*)
        package=true ;;
      *.md)
        markdown=true ;;
      *)
        package=true ;;
    esac
  done
  report
}
