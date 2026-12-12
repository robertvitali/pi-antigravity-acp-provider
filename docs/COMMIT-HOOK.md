# Commit-message hook

The executable `.githooks/commit-msg` is the repository copy of the
reviewed validator from `rules@1656f7bdeba92772345898050eaa46a401270da8`.
It checks the message format, not whether a review actually happened.

Activate once per clone. From the **primary checkout**, inspect
`git worktree list`. For each checkout, inspect
`git config --show-origin --show-scope --get-all core.hooksPath` and
`git rev-parse --path-format=absolute --git-path hooks`. List the active
hooks in each of those directories. Setting a hook directory changes
**all** hook types. Stop if it would drop another check or if you find an
unexpected worktree override. Preserve existing files; do not delete hooks.

Use a trusted, stable primary checkout of reviewed main. Do not let
delegated writers or unreviewed branches modify its hook directory.
Before switching, inspect the **destination** as well: `ls -la .githooks`
must show only the regular executable `commit-msg` in a real directory
(no symlinks, ignored files, or untracked hooks). Verify
`git ls-tree HEAD -- .githooks/commit-msg` shows mode `100755`, and that
the on-disk SHA-256 is
`9b78246e916b4fe50baf6029a30a1cd34f5426c01aa157a5ce759130786096c2`.
If any check fails, leave the existing configuration in place.

With other Git/config writers idle, run from the primary checkout root:

```sh
git config --local core.hooksPath "$(pwd -P)/.githooks"
```

Verify in each checkout that `git rev-parse --path-format=absolute --git-path hooks`
resolves to that same directory and its `commit-msg` is executable. The
absolute path lets older worktrees use the validator even before their
branches contain it. Keep the primary checkout on a revision carrying
only approved hook files. Recheck the directory and path after updating
or moving that checkout. The setup
changes neither global Git configuration nor other clones.
