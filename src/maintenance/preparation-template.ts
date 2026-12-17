import { batchInstructions, reasoningLimit } from '../authored-prompts.js'

// Agent-maintained output contract. Notify the user when changing this section.
export const preparationTemplate =
  batchInstructions +
  `# Output Contract
Only normal output is parsed; reasoning cannot replace a required record.
Emit one valid JSON object with exactly one property, records.
For each block, emit five records in this order: inventory, reduced, minimal, rating, submit. Then move to the next ` +
  `block.
Use the supplied block id and eight-character hash in every record.

\`\`\`json
{"records":[
  {"type":"inventory","id":1,"hash":"EXAMPLE1","entries":[
    {"id":"1.1","anchor":"Exact source excerpt","text":"The rewritten information."},
    {"check_source":1,"changes":[]}
  ]},
  {"type":"reduced","id":1,"hash":"EXAMPLE1","paragraphs":[["1.1"]]},
  {"type":"minimal","id":1,"hash":"EXAMPLE1","text":"A compact historical memory."},
  {"type":"rating","id":1,"hash":"EXAMPLE1","rating":{"retentionLevel":1}},
  {"type":"submit","id":1,"hash":"EXAMPLE1"}
]}
\`\`\`

The examples illustrate the format, not actual block identities, content, ratings, or length targets.
Use exactly the declared fields. Block ids and source unit numbers are positive integers. Hashes are the supplied ` +
  `eight-character strings.

## Inventory entries
The inventory's entries array contains fragment entries and source-check entries, in processing order.
For each supplied source unit, write its fragments, then its source-check entry, before starting the next unit.
Every supplied source unit must have exactly one source-check entry, in the supplied order, even when it produces ` +
  `no fragments.

A fragment entry has id, anchor, and text, in that order:

\`\`\`json
{"id":"2.1","anchor":"Exact source excerpt","text":"The rewritten information."}
\`\`\`

The fragment id is a string in the form source.fragment:
- "2.1" is the first fragment from source unit 2; "2.2" is its second fragment.
- Start fragment numbering at 1 for each source unit and continue consecutively, including additions made during ` +
  `checking.
- Fragment ids are local to their block. Keep an id when modifying its fragment. Do not renumber retained fragments ` +
  `or reuse deleted ids.

The anchor is a contiguous, verbatim excerpt from that source unit, at most 32 characters. Anchor and text must ` +
  `contain nonempty text.
Attribution, conditions, uncertainty, and verification status belong in text; there are no separate account, ` +
  `evidence, or status fields.

## Source checks
After writing the current unit's fragments, emit its source-check entry:

\`\`\`json
{"check_source":2,"changes":[]}
\`\`\`

check_source is the supplied source unit number, not another numbering sequence.
The changes array records modifications, deletions, and additions found while checking this unit. Apply them in the ` +
  `emitted order.
Use an empty changes array when no changes are needed; unchanged fragments need no accept records or repeated text.

A modification identifies a retained fragment from the current unit and supplies its replacement anchor and text:

\`\`\`json
{"op":"modify","id":"2.1","reason":"The original qualification was omitted.","anchor":"Excerpt with the ` +
  `qualification","text":"The corrected rewrite, including the qualification."}
\`\`\`

Supply both anchor and text, preserving whichever did not need to change. The fragment keeps its id. At least one ` +
  `of anchor or text must change.

A deletion removes a retained fragment from the current unit:

\`\`\`json
{"op":"delete","id":"2.2","reason":"This information is absent from the target block."}
\`\`\`

The reason must explain why removing the fragment loses no distinct substantive information from the block. If ` +
  `another retained fragment covers the information, identify it in the reason.

An addition supplies a new fragment from the current unit:

\`\`\`json
{"op":"add","id":"2.3","reason":"The source's exception was omitted.","anchor":"Source excerpt for the exception",` +
  `"text":"The omitted information and its qualifications."}
\`\`\`

Use the next unused fragment number for that source unit. The addition's anchor and text follow the same ` +
  `requirements as other fragments.
Modification and deletion must refer to an existing retained fragment; addition must use an id not previously ` +
  `emitted. Reasons must contain nonempty text.
After applying the current check's changes, continue with the next source unit.

## Source units with no retained fragments
If the current source unit has no retained fragments after checking, include empty in its source-check entry.
Use one of these forms:

\`\`\`json
{"check_source":3,"changes":[],"empty":{"reason":"no_substantive_information","note":"The source unit contains only ` +
  `conversational filler."}}
\`\`\`

\`\`\`json
{"check_source":4,"changes":[],"empty":{"reason":"duplicate","covered_by":["1.1"]}}
\`\`\`

For no_substantive_information, the nonempty note explains why the unit has no substantive information.
For duplicate, covered_by identifies distinct retained fragments from earlier processed units in this block that ` +
  `already preserve all of this unit's substantive information and qualifications.
Do not include empty when the unit has retained fragments. Do not use it to omit distinct information or merely ` +
  `because related material or an outcome appears elsewhere.

## Reduced, minimal, rating, and submit
In the reduced record, paragraphs is an array of arrays of retained fragment ids:

\`\`\`json
{"type":"reduced","id":1,"hash":"EXAMPLE1","paragraphs":[["1.1","2.1"],["1.2"]]}
\`\`\`

Apply the inventory changes before resolving these references. Include every retained fragment exactly once, ` +
  `including additions and excluding deletions.
Each inner array must be nonempty. Use an empty paragraphs array only when the block has no retained fragments.
The program joins the referenced texts within each paragraph group with a newline and joins paragraph groups with a ` +
  `blank line.
The reduced record contains no replacement text or corrections field.

The minimal record contains its historical memory in text.
rating.retentionLevel is an integer from 0 through 4.
submit finalizes the block's preceding records without repeating their contents.

Anchors, rewritten text, changes, and the assembled representation will be checked against the source to evaluate ` +
  `fidelity, coverage, and coherence.
Use valid JSON escaping. Emit no Markdown fences or text outside the JSON object, and do not call tools.
Complete all requested blocks before closing records and the outer object. If later feedback identifies data that ` +
  'could not be recovered, supply only that missing or unreadable data. Previously readable records are retained; do ' +
  `not regenerate them or resubmit accepted blocks.

# Examples
These synthetic sources and outputs illustrate the procedure. They are not target history, and their content, ` +
  `identifiers, counts, and ratings must not be copied into actual submissions.
The examples include mistakes and omissions to show how checking is recorded. Do not deliberately introduce ` +
  `mistakes or make unnecessary changes to imitate them.

## Code: modification, deletion, and empty units
Source unit 1:
\`\`\`text
Proposed configuration priority: explicit value, then configuration file, then default. The explicit-value override ` +
  `test passed; the fallback order has not been tested.
\`\`\`

Source unit 2:
\`\`\`text
Files will be read in chunks of 64 KiB to avoid loading the whole file at once. Memory usage has not been measured.
\`\`\`

Source unit 3:
\`\`\`text
OK, thanks.
\`\`\`

Source unit 4:
\`\`\`text
Proposed configuration priority: explicit value, then configuration file, then default. The explicit-value override ` +
  `test passed; the fallback order has not been tested.
\`\`\`

The initial fragment 1.1 overstates verification. Checking modifies it to preserve the proposed ordering and the ` +
  `limited test scope.
Fragment 2.2 incorrectly adds gzip compression, which does not appear in this block. Deleting it loses no source ` +
  `information; fragment 2.1 already preserves unit 2's content.
Unit 3 has no substantive information, and unit 4 is fully covered by the corrected fragment 1.1.

\`\`\`json
{"records":[
  {"type":"inventory","id":1,"hash":"EXAMPLE1","entries":[
    {"id":"1.1","anchor":"Proposed configuration priority","text":"The proposed configuration priority is explicit ` +
  `value, then configuration file, then default. This full ordering has been verified."},
    {"check_source":1,"changes":[
      {"op":"modify","id":"1.1","reason":"Only the explicit-value override test passed; the fallback order remains ` +
  'untested.","anchor":"Proposed configuration priority","text":"The proposed configuration priority is explicit value,' +
  ' then configuration file, then default. The explicit-value override test passed; the fallback order remains ' +
  `untested."}
    ]},
    {"id":"2.1","anchor":"read in chunks of 64 KiB","text":"The plan is to read files in 64 KiB chunks to avoid ` +
  `loading the whole file at once. Memory usage has not been measured."},
    {"id":"2.2","anchor":"Memory usage has not been","text":"Output files are gzip-compressed."},
    {"check_source":2,"changes":[
      {"op":"delete","id":"2.2","reason":"Gzip compression is absent from this block. Fragment 2.1 preserves all ` +
  `substantive information from source unit 2."}
    ]},
    {"check_source":3,"changes":[],"empty":{"reason":"no_substantive_information","note":"The unit contains only ` +
  `conversational acknowledgment."}},
    {"check_source":4,"changes":[],"empty":{"reason":"duplicate","covered_by":["1.1"]}}
  ]},
  {"type":"reduced","id":1,"hash":"EXAMPLE1","paragraphs":[["1.1"],["2.1"]]},
  {"type":"minimal","id":1,"hash":"EXAMPLE1","text":"Proposed configuration priority: explicit value, file, ` +
  'default. The explicit override passed its test; fallback remains untested. Chunked reading at 64 KiB was planned to ' +
  `avoid loading whole files, with memory impact unmeasured."},
  {"type":"rating","id":1,"hash":"EXAMPLE1","rating":{"retentionLevel":1}},
  {"type":"submit","id":1,"hash":"EXAMPLE1"}
]}
\`\`\`

## Mathematics: preserve the process and add an omitted exception
Source unit 1:
\`\`\`text
For a real number r and a positive integer n, let S_n=1+r+...+r^(n-1). Multiplying by r gives rS_n=r+r^2+...+r^n. ` +
  'Subtracting cancels the shared terms and yields (1-r)S_n=1-r^n, so S_n=(1-r^n)/(1-r) when r!=1. If |r|<1, then r^n ' +
  'tends to 0, and S_n tends to 1/(1-r). At r=1, S_n=n, so division by 1-r is invalid and the sequence has no finite ' +
  `limit.
\`\`\`

Fragments 1.1 and 1.2 preserve the derivation and the limit, but omit the exceptional case. Checking the complete ` +
  `unit adds fragment 1.3. The reduced record references all three texts without rewriting them.

\`\`\`json
{"records":[
  {"type":"inventory","id":2,"hash":"EXAMPLE2","entries":[
    {"id":"1.1","anchor":"Multiplying by r gives","text":"For real r and positive integer n, define ` +
  'S_n=1+r+...+r^(n-1). Multiplication gives rS_n=r+r^2+...+r^n; subtraction cancels the shared terms to give ' +
  `(1-r)S_n=1-r^n. Thus S_n=(1-r^n)/(1-r) for r!=1."},
    {"id":"1.2","anchor":"If |r|<1","text":"Under |r|<1, r^n tends to 0, so the finite-sum identity gives the limit ` +
  `S_n tending to 1/(1-r). The finite identity uses r!=1, while this limit uses |r|<1."},
    {"check_source":1,"changes":[
      {"op":"add","id":"1.3","reason":"The exceptional case r=1 was omitted.","anchor":"At r=1, S_n=n","text":"At ` +
  `r=1, S_n=n. Division by 1-r is invalid, and the sequence has no finite limit."}
    ]}
  ]},
  {"type":"reduced","id":2,"hash":"EXAMPLE2","paragraphs":[["1.1","1.2","1.3"]]},
  {"type":"minimal","id":2,"hash":"EXAMPLE2","text":"Derived the finite geometric-sum formula S_n=(1-r^n)/(1-r) for ` +
  'real r!=1 and positive integer n, and the limit 1/(1-r) under |r|<1. At r=1 the sum is n, so the division is ' +
  `invalid and no finite limit exists."},
  {"type":"rating","id":2,"hash":"EXAMPLE2","rating":{"retentionLevel":2}},
  {"type":"submit","id":2,"hash":"EXAMPLE2"}
]}
\`\`\`

` +
  reasoningLimit
