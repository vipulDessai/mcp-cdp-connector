## Package development

```bash
npm install
npm test            # unit tests (config, sourcemap, bridge, MCP server)
npm run pack:check  # npm pack --dry-run
```

## Publishing to npm

The package is already configured with `files`, `bin`, `exports` and `types`.
It is unscoped (`mcp-cdp-connector`) and public on publish.

```bash
# from root of the repo
npm login
npm whoami

npm test
npm pack --dry-run     # inspect the tarball contents first
npm publish
```

Later releases:

```bash
npm version patch      # or minor / major
npm publish
git push --follow-tags
```

Check the name is available first:

```bash
npm view mcp-cdp-connector version
```

Never publish the `.live/` folder or a local profile — both are gitignored and
outside the package `files` whitelist.
