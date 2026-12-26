# Linux builds and GitHub Releases

[Whisper Local on CircleCI](https://app.circleci.com/pipelines/circleci/VgDMAZGaihGMhfnjKQTiY6/YC6agsMr9MMB8vHaApcQ6R) uses the GitHub App connection to this repository. The trigger runs [the checked-in configuration](../.circleci/config.yml) on pushes. The application ID, package names, update feed and [public downloads](https://github.com/valoche-68/whisprlocal/releases) stay with WhisprLocal.

## Running a pipeline

Start a pipeline on the reviewed commit of `main` and select the `delivery` parameter. A push uses the first option.

| Value | Result |
| --- | --- |
| `checks` | Tests and renderer build only. No packages stored. |
| `packages` | Same checks, then a verified Linux build. The five release files appear under the job’s Artifacts tab on CircleCI. |
| `github` | Same build, then a separate job creates a draft on GitHub through a CircleCI workspace. Requires the restricted context below. |

On other branches, all three choices run checks only. The build job has no GitHub release credentials. It runs the Node 24 tests before rebuilding native dependencies for Electron on Ubuntu 22.04. A conflict report, failed package check, missing helper or failed QEMU SQLite check blocks delivery.

## Publish from a trusted checkout

For `packages`, download all five artifacts into an empty directory outside the repository. Compare the package hashes to the build log and check that the pipeline SHA equals the reviewed SHA on main. From a clean checkout of that commit, use the GitHub CLI signed in on the maintainer’s machine.

```bash
bash scripts/whisprlocal/circle-draft.sh /path/to/verified-files "$(git rev-parse HEAD)"
```

The same script runs in the `github` job. It verifies the exact asset list, package digests, updater manifest and the remote commit. A retry can only replace files in a draft for the same version and commit. Existing tags and published versions are protected.

## Optional direct draft upload

Restrict the CircleCI context `whisprlocal-release` to this project and to the protected main branch. Block SSH reruns and custom configuration sources. Only then add `GH_TOKEN` to that context, using a fine-grained GitHub credential restricted to this repository with Contents read/write. Keep it out of project-wide variables and source control. Use `packages` if these restrictions are unavailable.

Review the five files in the draft, test the archive with an isolated profile, check upgrade and rollback, and write release notes before making the release public. No pipeline publishes a stable version automatically.

The [upstream review](UPSTREAM.md) and GitHub Pages deployment are separate from binary delivery.
