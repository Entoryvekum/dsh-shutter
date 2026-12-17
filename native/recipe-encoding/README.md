# Pinned DeepSeek recipe encoding source

This directory contains the `deepseek-recipe-encoding` 0.2.0 crate from
`https://github.com/deepseek-ai/deepseek-recipe`, revision
`93b0fd229cc9ffa6b1a8c63d42b0bf741bbec170`.
The upstream MIT license and copyright are retained in `LICENSE`.

## Baseline import

The baseline commit imports every tracked file in the upstream crate. All
`src/` files and `LICENSE` are byte-for-byte originals. `UPSTREAM-SOURCES.json`
records every upstream file path and SHA-256 digest, plus the imported baseline
digest, so the only adjusted upstream file is explicit: `Cargo.toml`.

The original manifest inherits package metadata and dependencies from the
upstream workspace. A standalone path dependency cannot use that workspace,
so the baseline manifest spells out exactly the inherited values, versions,
and features. `deepseek-recipe-core` keeps version `0.2.0` and uses the same
complete Git revision as the existing native dependency, instead of the
upstream workspace-relative path. The package readme now resolves to this
provenance document; upstream's inherited `README.md` referred to its repository
root. The upstream workspace manifest digest is recorded alongside file hashes.
Registry resolutions continue to be controlled by the consuming native
`Cargo.lock`; the baseline does not resolve new versions or change that lock.

The baseline commit made no renderer/tokenizer behavior changes and was not
yet connected to production. Production now uses this crate as its only path
encoding dependency. Subsequent capability commits implement only
the approved provenance and token-offset contract. Their diffs are relative to
this auditable original source, rather than untracked changes in Cargo caches.

## Local capability changes

`src/lib.rs` exposes message/field and explicit-image provenance.
`src/v4/dsv41.rs` carries it through the original normalization and one shared
rendering path; V4 rendering remains unchanged. `src/tokenizer.rs` shares the
original special/plain partitioning between IDs-only and byte-offset encoding.
`src/v4/mod.rs` points its existing tokenizer tests at the same pinned artifact
shipped by this repository. `npm run test:rust` runs the original and added
crate unit tests plus the native package's pinned-upstream oracle, under the
one consuming `native/context-meter/Cargo.lock`.

## Provenance and native consumers

`render_conversation_with_origins` returns the same `RenderedPrompt` together
with disjoint `RenderedMessageSpan` and explicit `RenderedImageSpan` values.
Message indices refer to the original `Conversation.messages` array before
user merging or tool-result sorting. A span's `byte_range` is in the complete
UTF-8 prompt. `source_byte_range` exists only for copied content/reasoning and
is in that already-converted recipe field, never in DSH JSON or source-event
bytes. Transformed tool calls have their original call-array index and no
fabricated copy range. User joiners belong to the following original message;
message templates belong to the original message that created them. Global
BOS/thinking/tool/response-format additions and generation tails have no
message owner. Native conversion separately retains its own field fragments
and real call identities, so an assistant merge cannot lose DSH positions.

`PromptTokenizer::encode_with_offsets` returns IDs and same-length byte ranges
from the same explicit-special/plain partitions as `encode_ids`. Unicode byte
pieces can have overlapping ranges. The native client uses intersecting whole
tokens for block coverage; it does not split a BPE token or sum covers as
occupancy. Full I/plan first difference p and independently counted prefixes
remain distinct quantities.

The crate does not read attachment bytes or invent content identity. Native
`op=inspect` associates each original message/image ordinal with a required
immutable identity and geometry, then expands the same local visual slots for
length, prefix and block coordinates. See `../context-meter/README.md` for the
complete current JSONL schema. Same-size different images are not equal.
Native batch source caches and its two-input cross-operation token cache have
separate lifetimes; only tokens may be shared by equal billing fingerprints
when original message segmentations differ. No call or measurement identity
is reused as a consequence of pure computation reuse.
