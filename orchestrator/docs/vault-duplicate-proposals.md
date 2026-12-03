# Duplicate note proposals

A duplicate candidate can become one pending vault proposal. The only write
path is still `approveVaultProposal`: this pass stores a proposal and does
not change a note, move one, or delete one. No model is called. The weekly
run that would call this pass is a later slice, as is showing the kind in
the app.

`proposeForCandidate` in `orchestrator/src/vault-dupe-proposals.ts` chooses
the kind. `approveVaultProposal` enforces the source hashes and the evidence
rule.

## Which kind a candidate becomes

| Candidate | Kind | Proposal |
| --- | --- | --- |
| `exact` or `normalized` | `DUPLICATE` | The note that steps aside gets `gilt: nein` and `ersetzt_durch` pointing at the note that remains. The body is unchanged. |
| `near` or `contained`, without `differs-negation` or `differs-number` | `REVIEW` | The smaller note gets only `pruefen_mit` pointing at the other note. Nothing is merged. |
| `reasons` contain `differs-negation` or `differs-number` | `CONFLICT` | The smaller note gets `konflikt_mit`. Neither note is set aside, and neither gains `gilt: nein`. |

The note that steps aside is the lexicographically greater path, unless
exactly one of the two has no incoming link. That note steps aside instead.
An incomplete vault walk does not use link counts.

The smaller note is the contained note when the candidate names one, and
otherwise the lexicographically lesser path.

`SUPERSEDE` is never created here. Age or a date is not a reason to call a
note out of date. `MERGE` is never created here either. Both kinds still
have an approval check, for a proposal a person built by hand.

## Evidence

When `sources` is set, approval reads each named note and requires the same
SHA-256 as the proposal. A missing or changed note is `proposal_stale`.
Nothing is written.

For `DUPLICATE`, `SUPERSEDE` and `MERGE`, every non-empty line under a
`## Quelle` heading, and every wikilink on those lines, must still show up
on the note that remains. A fenced code block is skipped. The check runs
before any snapshot.

For `DUPLICATE` and `SUPERSEDE` the note that remains is the other source,
as it is on disk. The new text of the note being set aside does not count:
that note is no longer current, so a source that exists only there is lost.
For `MERGE` the new text is what remains, and it must also keep every
`## Quelle` line of the note being kept.

If a mark is missing, approval throws `evidence_lost` and writes nothing.
The app shows that code in English, German and French.

A proposal stored before these fields existed has no `kind`, `sources` or
`pairKey`. Approval still writes exactly the text it already stored.

## The same pair twice

`pairKey` is the two vault paths, sorted, separated by a newline. A second
open proposal for that key is not stored. A refused proposal for that key
is not stored again while both source hashes are unchanged. After a source
changes, a fresh candidate may be stored.

## Later slices

- The weekly pass, the cap of 10, and skipping a week that already ran.
- Showing `kind` on the proposal card. The stored field is enough for that;
  there is no new route.
