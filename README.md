# setup-six

Installs [Six](https://github.com/PetalNet/six-releases) on a GitHub Actions
runner and restores its cache.

```yaml
permissions:
  contents: read
jobs:
  six:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: PetalNet/setup-six@v1
      - run: six build GROUP
```

It needs an x86-64 Linux runner and a `plan.roc` at the root of the repository.

| Input | Default | Meaning |
| --- | --- | --- |
| `version` | the release that this action pins | A tag of `PetalNet/six-releases` |
| `sha256` | that release's checksum | The SHA-256 of its `six-x86_64-linux`. Set it with `version` |
| `cache` | `true` | Whether to use GitHub's cache for Six's results and toolchains |

Every run restores the cache. Only pushes to the default branch and manual runs
of it save one, after the job succeeds, and only when `Cargo.lock`,
`pnpm-lock.yaml`, `pubspec.lock` or the Six version changes.

## Untrusted code

A plan can run code outside Six's sandbox. Give the job no secrets and a
read-only token, and don't build pull requests from strangers on a self-hosted
runner.

On GitHub's runners the action lifts Ubuntu's limit on unprivileged user
namespaces, which the sandbox needs. It leaves self-hosted machines alone, and
fails there if namespaces are blocked.
