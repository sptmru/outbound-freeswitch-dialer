# Issue tracker

Track issues and specs in GitHub Issues for [sptmru/outbound-freeswitch-dialer](https://github.com/sptmru/outbound-freeswitch-dialer/issues), the `origin` remote. Pass `--repo sptmru/outbound-freeswitch-dialer` to each `gh issue` command. Use the full repository path in `gh api` requests so they target the same tracker when the checkout also has the `client` remote.

## Work with issues

| Action                   | Command after `gh issue --repo sptmru/outbound-freeswitch-dialer`                 |
| ------------------------ | --------------------------------------------------------------------------------- |
| Publish a ticket or spec | `create --title "Issue title" --body-file BODY_FILE`                              |
| Fetch a ticket           | `view ISSUE --json number,title,body,labels,comments,assignees,state`             |
| Find open tickets        | `list --state open --json number,title,labels,assignees` with `--label` as needed |
| Comment                  | `comment ISSUE --body-file BODY_FILE`                                             |
| Change labels            | `edit ISSUE --add-label LABEL` or `edit ISSUE --remove-label LABEL`               |
| Close                    | Post the resolution as a comment, then run `close ISSUE`.                         |

Read [Triage labels](triage-labels.md) when a skill asks you to use a triage role.

## Parent issues and dependencies

Use native GitHub relationships for new tickets. In the commands below, issue placeholders are issue numbers. Look up the numeric database ID for a child or blocker with `gh api repos/sptmru/outbound-freeswitch-dialer/issues/ISSUE --jq '.id'`.

- Attach a child to its parent with `gh api --method POST repos/sptmru/outbound-freeswitch-dialer/issues/PARENT/sub_issues -F sub_issue_id=CHILD_ID`. If sub-issues are unavailable, add the child to the parent's task list and put `Part of #PARENT` in the child body.
- Mark a child as blocked by another issue with `gh api --method POST repos/sptmru/outbound-freeswitch-dialer/issues/CHILD/dependencies/blocked_by -F issue_id=BLOCKER_ID`. If native dependencies are unavailable, add a `Blocked by` line linking the blockers in the issue body.
- Count open native blockers with `gh api repos/sptmru/outbound-freeswitch-dialer/issues/ISSUE --jq '.issue_dependencies_summary.blocked_by'`.
- For existing backlog tickets, also check the dependencies and any qualifications recorded in the issue body and parent tracker. All applicable blockers must be resolved before starting.

See GitHub's [sub-issue API](https://docs.github.com/en/rest/issues/sub-issues) and [issue dependency API](https://docs.github.com/en/rest/issues/issue-dependencies).

## Pull requests as a triage surface

**PRs as a request surface: no.**

When this flag is set to `yes`, apply the same triage states to external pull requests and use the equivalent `gh pr` operations with the same explicit repository. A bare issue number can also identify a pull request. Use `gh pr view` to check before treating it as a GitHub issue when PR triage is enabled.

## Wayfinding

- Use one issue with the `wayfinder:map` label for the map. Add its tickets as sub-issues and label them `wayfinder:research`, `wayfinder:prototype`, `wayfinder:grilling`, or `wayfinder:task`.
- List children in map order with `gh api --paginate repos/sptmru/outbound-freeswitch-dialer/issues/MAP/sub_issues`. Use the map's task list when it holds the children. Select the first open, unassigned issue whose blockers are resolved.
- Claim an issue with `gh issue edit ISSUE --repo sptmru/outbound-freeswitch-dialer --add-assignee @me`.
- Resolve it by posting the outcome, closing the issue, and adding a summary and link under `Decisions so far` in the map.
