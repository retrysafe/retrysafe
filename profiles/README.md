# Effect Profiles

One YAML file per provider operation, at provider/operation.yaml. The schema, loader and validator live in `packages/profiles`. Every fact comes from the provider's public documentation; a `null` means the documentation does not say, and carries a comment. Check them all with `pnpm profiles:validate`.
