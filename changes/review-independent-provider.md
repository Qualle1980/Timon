---
type: changed
---
Reviews now run on another model vendor than the code they judge: when the planned reviewer is the same vendor, the review moves to an available provider of another vendor (Claude and Grok first), and when none is available it is blocked with the reason instead of passing. Setting: `TIMON_REVIEW_INDEPENDENT_PROVIDER`.
