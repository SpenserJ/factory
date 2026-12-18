# Claims are optional and queue acceptance transfers responsibility per Task

For implementation work, the daemon serializes Claims and verifies GitHub assignment before queueing because two daemons using the same account cannot tell from assignment alone which one won. Peer review requires no assignment: the factory skips PRs already planned or reviewed. Once the queue accepts a Task, a later Run failure belongs to that Task and does not entitle the Trigger to queue another in its place.
