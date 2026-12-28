# `@oxc-node/core`

Transformer and register for Node.js projects.

## Usage

```bash
node --import @oxc-node/core/register ./path/to/entry.ts
```

In CI, the source build started TypeScript files
[faster than Node.js' own type stripping](https://github.com/oxc-project/oxc-node#faster-than-nodejs-type-stripping):
it saved about 20% to 40% of the time on Node.js 22.24.0 and 24.24.0, for programs that import no
packages.
