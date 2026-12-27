# setup-six

Installs [Six](https://github.com/PetalNet/six-releases) on a GitHub Actions
runner and keeps its results in GitHub's cache.

```yaml
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read
jobs:
  six:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: PetalNet/setup-six@v4
        with:
          infer: true
```

With `infer`, the action runs the workflows in `plan.roc` whose `on` lists the
event. GitHub decides when to start a run, so its `on` must cover the plan's: a
cron expression has to match exactly. If no workflow matches, the step passes.
To choose what runs yourself, leave `infer` out and add `- run: six build GROUP`.

It needs an x86-64 Linux runner and a `plan.roc` at the root of the repository.

| Input | Default | Meaning |
| --- | --- | --- |
| `version` | the release that this action pins | A tag of `PetalNet/six-releases` |
| `sha256` | that release's checksum | The SHA-256 of its `six-x86_64-linux`. Set it with `version` |
| `cache` | `true` | Whether to keep Six's results in GitHub's cache |
| `infer` | `false` | Whether to run the plan's workflows for a push to a branch, a pull request or a schedule |

## Cache

The action keeps each result as an entry of its own in GitHub's cache. A run
downloads the files of the results that it uses, and saves the results that it
makes, even if the job fails later. GitHub deletes entries that no run has used
for 7 days, and the least recently used ones once a repository has more than
10 GB. So there is nothing to clean up.

GitHub limits how often a repository can look up entries. So each job also keeps
an index, one entry with the first 64 KiB of every result it used. It looks up
only the results that the index lacks and the larger ones whose files it needs.
Once a day it looks up each result again, so that GitHub does not delete it as
unused. A job that uses fewer than 100 results has no index.

A pull request reads what the default branch saved. GitHub keeps what it saves
apart, so only later runs of the same pull request can read it. The action uses
the cache for `push`, `pull_request`, `merge_group`, `schedule` and
`workflow_dispatch`. For any other event, such as `pull_request_target`, it
does not, because such a run can hold a stranger's code and still save entries
for the default branch.

GitHub accepts 200 new entries a minute from a repository. The action uploads at
most 150, so a first run can wait for its uploads at the end of the job. If
GitHub's cache fails, Six builds what it lacks.

Set `cache: "false"` in a job that runs `six export`. Published results must not
come from an unsigned cache.

## Untrusted code

A pull request can change its own plan, and so what the job runs. Give the job no
secrets and a read-only token, and don't build pull requests from strangers on a
self-hosted runner.

On GitHub's runners the action lifts Ubuntu's limit on unprivileged user
namespaces, which the sandbox needs. It leaves self-hosted machines alone, and
fails there if namespaces are blocked.
