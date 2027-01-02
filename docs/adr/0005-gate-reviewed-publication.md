# The daemon publishes reviewed commits and the Produced PR together

An opt-in `own-pr` Posting Gate gives the daemon, not a Session, responsibility for pushing the reviewed revision and publishing the Produced PR. Keeping both writes under one decision lets the daemon verify the expected remote head and reconcile a partial publication on Retry. The Gate takes precedence over [explicit Session permissions](0004-explicit-permission-to-open-a-pr.md), which remain separate for opening and updating without a Gate.

Every changed publication requires approval by default. To avoid repeated prompts on revisits, `first-time` lets a confirmed publication authorize later reviewed pushes and title, description or demo edits for that exact PR in that Run. Skipping grants nothing, and the permission never covers other posts, reviews or merges.
