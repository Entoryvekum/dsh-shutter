use std::cmp::Reverse;
use std::collections::{hash_map::Entry, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use tantivy::collector::{Count, TopDocs};
use tantivy::query::{QueryParser, TermQuery};
use tantivy::schema::{
    Field, IndexRecordOption, Schema, TantivyDocument, TextFieldIndexing, TextOptions, Value, FAST,
    INDEXED, STORED,
};
use tantivy::snippet::SnippetGenerator;
use tantivy::tokenizer::{LowerCaser, RegexTokenizer, TextAnalyzer};
use tantivy::{doc, DocId, Index, IndexReader, IndexWriter, Score, SegmentReader, Term};

pub type SearchError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Span {
    seq: u64,
    start: usize,
    end: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchDocument {
    number: u64,
    text: String,
    spans: Vec<Span>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
pub enum SearchCommand {
    Search {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "corpusId")]
        corpus_id: String,
        documents: Vec<SearchDocument>,
        query: String,
        limit: usize,
    },
    DropCorpus {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "corpusId")]
        corpus_id: String,
    },
}

struct SearchRequest {
    documents: Vec<SearchDocument>,
    query: String,
    limit: usize,
}

/// One process owns exact-Binding RAM corpora; even BM25 statistics cannot cross corpora.
pub struct SearchIndex {
    corpora: HashMap<String, SessionIndex>,
}

impl SearchIndex {
    /// Transient cache ownership only. Indexes are created on demand, never persisted.
    pub fn new() -> Self {
        Self {
            corpora: HashMap::new(),
        }
    }

    /// Transient RAM ownership only. A drop acknowledgement follows actual removal; repeat
    /// drops are harmless. Search keys/metadata are rebuildable, never completion evidence.
    pub fn execute(&mut self, command: SearchCommand) -> Result<JsonValue, SearchError> {
        match command {
            SearchCommand::Search {
                request_id,
                corpus_id,
                documents,
                query,
                limit,
            } => {
                if corpus_id.is_empty() || request_id.is_empty() {
                    return Err("search requires corpus and request identities".into());
                }
                let input = SearchRequest {
                    documents,
                    query,
                    limit,
                };
                SessionIndex::validate(&input)?;
                let corpus = match self.corpora.entry(corpus_id) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => entry.insert(SessionIndex::new()?),
                };
                let mut reply = corpus.search(input)?;
                reply
                    .as_object_mut()
                    .ok_or("search did not return an object")?
                    .insert("requestId".into(), json!(request_id));
                Ok(reply)
            }
            SearchCommand::DropCorpus {
                request_id,
                corpus_id,
            } => {
                if corpus_id.is_empty() || request_id.is_empty() {
                    return Err("drop requires corpus and request identities".into());
                }
                self.corpora.remove(&corpus_id);
                Ok(json!({ "requestId": request_id, "dropped": true }))
            }
        }
    }
}

struct SessionIndex {
    index: Index,
    reader: IndexReader,
    number: Field,
    raw: Field,
    spans: Field,
    indexed: HashSet<u64>,
}

impl SessionIndex {
    /// Transient RAM/read ownership only; no per-session writer thread or write buffer is retained.
    fn new() -> Result<Self, SearchError> {
        let mut schema = Schema::builder();
        let number = schema.add_u64_field("number", INDEXED | STORED | FAST);
        let raw = schema.add_text_field(
            "raw",
            TextOptions::default()
                .set_indexing_options(
                    TextFieldIndexing::default()
                        .set_tokenizer("archive")
                        .set_index_option(IndexRecordOption::WithFreqsAndPositions),
                )
                .set_stored(),
        );
        let spans = schema.add_text_field("spans", STORED);
        let index = Index::create_in_ram(schema.build());
        // Words/code identifiers remain whole; CJK characters have positions for phrase queries.
        // This search analyzer is unrelated to the pinned DeepSeek token-length metric.
        let analyzer = TextAnalyzer::builder(RegexTokenizer::new(
            r"[\p{Latin}\p{N}_]+|[\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}]",
        )?)
        .filter(LowerCaser)
        .build();
        index.tokenizers().register("archive", analyzer);
        let reader = index.reader()?;
        Ok(Self {
            index,
            reader,
            number,
            raw,
            spans,
            indexed: HashSet::new(),
        })
    }

    /// Entry validation before any index mutation; only original immutable document text is accepted.
    fn validate(input: &SearchRequest) -> Result<(), SearchError> {
        if input.query.trim().is_empty() || !(1..=50).contains(&input.limit) {
            return Err("search requires a nonempty query and limit 1..50".into());
        }
        let mut numbers = HashSet::new();
        for document in &input.documents {
            if document.number == 0 || !numbers.insert(document.number) {
                return Err("document numbers must be positive and unique".into());
            }
            let length = document.text.chars().count();
            let mut end = 0;
            let mut previous = None;
            for span in &document.spans {
                if span.start != end
                    || span.end <= span.start
                    || span.end > length
                    || previous.is_some_and(|seq| seq >= span.seq)
                {
                    return Err(
                        "document spans must cover the text in original message order".into(),
                    );
                }
                end = span.end;
                previous = Some(span.seq);
            }
            if end != length {
                return Err("document spans do not cover its text".into());
            }
        }
        Ok(())
    }

    /// IDEMPOTENT CACHE: immutable (session, block) keys admit once; commit/reload precedes queries.
    /// This is rebuildable derived data, not a Shutter business completion or lifecycle mutation.
    fn search(&mut self, input: SearchRequest) -> Result<JsonValue, SearchError> {
        // Pure existing-source validation, before opening this request's writer. Explicit
        // duplicates must agree with the already stored bytes and geometry; ordinary cache
        // hits send no document. No JS/body cache or second stored representation is needed.
        for incoming in &input.documents {
            if !self.indexed.contains(&incoming.number) {
                continue;
            }
            let searcher = self.reader.searcher();
            let query = TermQuery::new(
                Term::from_field_u64(self.number, incoming.number),
                IndexRecordOption::Basic,
            );
            let (count, matches) =
                searcher.search(&query, &(Count, TopDocs::with_limit(1).order_by_score()))?;
            if count != 1 {
                return Err("indexed archive number has no unique stored original".into());
            }
            let stored: TantivyDocument = searcher.doc(matches[0].1)?;
            let text = stored
                .get_first(self.raw)
                .and_then(|value| value.as_str())
                .ok_or("indexed archive number lost its stored original text")?;
            let spans: Vec<Span> = serde_json::from_str(
                stored
                    .get_first(self.spans)
                    .and_then(|value| value.as_str())
                    .ok_or("indexed archive number lost its stored source spans")?,
            )?;
            if text != incoming.text || spans != incoming.spans {
                return Err("immutable archive original text or source spans changed".into());
            }
        }
        let additions: Vec<_> = input
            .documents
            .into_iter()
            .filter(|document| !self.indexed.contains(&document.number))
            .collect();
        if !additions.is_empty() {
            // Transient single-writer ownership: release its buffer/threads before the next query.
            let mut writer: IndexWriter = self.index.writer_with_num_threads(1, 20_000_000)?;
            for document in &additions {
                writer.add_document(
                    doc!(self.number => document.number, self.raw => document.text.as_str(),
                    self.spans => serde_json::to_string(&document.spans)?),
                )?;
            }
            writer.commit()?;
            writer.wait_merging_threads()?;
            self.reader.reload()?;
            self.indexed
                .extend(additions.iter().map(|document| document.number));
        }
        let mut parser = QueryParser::for_index(&self.index, vec![self.raw]);
        parser.set_conjunction_by_default();
        let query = match parser.parse_query(&input.query) {
            Ok(query) => query,
            Err(error) => return Ok(json!({ "error": error.to_string() })),
        };
        // User query syntax must search content, not expose private index fields or match-all.
        let mut has_terms = false;
        let mut foreign_field = false;
        query.query_terms(&mut |term, _| {
            has_terms = true;
            foreign_field |= term.field() != self.raw;
        });
        if !has_terms || foreign_field {
            return Ok(
                json!({ "error": "Use content terms or quoted phrases, not metadata fields or match-all" }),
            );
        }
        let searcher = self.reader.searcher();
        let collector = TopDocs::with_limit(input.limit).tweak_score(|segment: &SegmentReader| {
            let numbers = segment
                .fast_fields()
                .u64("number")
                .expect("declared number fast field")
                .first_or_default_col(0);
            move |doc: DocId, score: Score| (score, Reverse(numbers.get_val(doc)))
        });
        let mut snippets = SnippetGenerator::create(&searcher, query.as_ref(), self.raw)?;
        snippets.set_max_num_chars(150);
        let mut hits = Vec::new();
        for (_, address) in searcher.search(query.as_ref(), &collector)? {
            let document: TantivyDocument = searcher.doc(address)?;
            let number = document
                .get_first(self.number)
                .and_then(|v| v.as_u64())
                .ok_or("missing stored block number")?;
            let text = document
                .get_first(self.raw)
                .and_then(|v| v.as_str())
                .ok_or("missing stored raw text")?;
            let spans: Vec<Span> = serde_json::from_str(
                document
                    .get_first(self.spans)
                    .and_then(|v| v.as_str())
                    .ok_or("missing stored source spans")?,
            )?;
            let snippet = snippets.snippet(text);
            // External query semantics: an OR/match-all branch can match without
            // any content term. Report unsupported query input, not index corruption.
            let Some(first) = snippet.highlighted().first() else {
                return Ok(
                    json!({ "error": "Every match must have a content term for its hit window; remove match-all alternatives" }),
                );
            };
            let fragment_start = text
                .find(snippet.fragment())
                .ok_or("snippet lost its original text")?;
            let anchor = text[..fragment_start + first.start].chars().count();
            let chars: Vec<char> = text.chars().collect();
            let end = (anchor.saturating_sub(20) + 50).min(chars.len());
            let start = end.saturating_sub(50);
            let window: String = chars[start..end].iter().collect();
            let source_seqs: Vec<u64> = spans
                .iter()
                .filter(|span| span.start < end && span.end > start)
                .map(|span| span.seq)
                .collect();
            hits.push(json!({ "number": number, "window": { "text": window, "sourceSeqs": source_seqs } }));
        }
        Ok(json!({ "hits": hits }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(value: JsonValue) -> SearchCommand {
        let mut value = value;
        value
            .as_object_mut()
            .unwrap()
            .insert("requestId".into(), json!("test-request"));
        serde_json::from_value(value).unwrap()
    }

    fn query(corpus: &str, documents: JsonValue, query: &str) -> SearchCommand {
        command(
            json!({ "op": "search", "corpusId": corpus, "documents": documents,
            "query": query, "limit": 5 }),
        )
    }

    fn document(number: u64, text: &str) -> JsonValue {
        json!({ "number": number, "text": text,
            "spans": [{ "seq": number, "start": 0, "end": text.chars().count() }] })
    }

    #[test]
    fn duplicate_body_must_equal_the_existing_stored_original() {
        let mut index = SearchIndex::new();
        let original = index
            .execute(query("a", json!([document(1, "alpha")]), "alpha"))
            .unwrap();
        let error = index
            .execute(query("a", json!([document(1, "omega")]), "omega"))
            .unwrap_err();
        assert!(error.to_string().contains("immutable archive original"));
        assert_eq!(
            index.execute(query("a", json!([]), "alpha")).unwrap(),
            original
        );
        assert_eq!(
            index.execute(query("a", json!([]), "omega")).unwrap()["hits"],
            json!([])
        );
        assert_eq!(
            index
                .execute(query("a", json!([document(1, "alpha")]), "alpha"))
                .unwrap(),
            original
        );
        // The same number in a different actual corpus has a different immutable original.
        let other = index
            .execute(query("b", json!([document(1, "omega")]), "omega"))
            .unwrap();
        assert_eq!(other["hits"][0]["window"]["text"], "omega");
        assert_eq!(
            index.execute(query("a", json!([]), "alpha")).unwrap(),
            original
        );
    }

    #[test]
    fn duplicate_geometry_compares_all_original_span_fields() {
        let mut index = SearchIndex::new();
        let original = json!({"number":1,"text":"alpha beta","spans":[
            {"seq":10,"start":0,"end":5},{"seq":20,"start":5,"end":10}
        ]});
        let expected = index
            .execute(query("a", json!([original]), "beta"))
            .unwrap();
        for changed in [
            json!([{ "seq":10,"start":0,"end":6 }, {"seq":20,"start":6,"end":10}]),
            json!([{ "seq":11,"start":0,"end":5 }, {"seq":20,"start":5,"end":10}]),
        ] {
            let duplicate = json!({"number":1,"text":"alpha beta","spans":changed});
            let error = index
                .execute(query("a", json!([duplicate]), "beta"))
                .unwrap_err();
            assert!(error.to_string().contains("immutable archive original"));
            assert_eq!(
                index.execute(query("a", json!([]), "beta")).unwrap(),
                expected
            );
        }
        assert_eq!(
            index
                .execute(query("a", json!([original]), "beta"))
                .unwrap(),
            expected
        );
    }

    #[test]
    fn inconsistent_duplicate_rejects_before_any_new_document_is_written() {
        let mut index = SearchIndex::new();
        let before = index
            .execute(query("a", json!([document(1, "alpha")]), "alpha"))
            .unwrap();
        for documents in [
            json!([document(2, "newneedle"), document(1, "omega")]),
            json!([document(1, "omega"), document(2, "newneedle")]),
        ] {
            assert!(index.execute(query("a", documents, "newneedle")).is_err());
            assert!(!index.corpora["a"].indexed.contains(&2));
            assert_eq!(
                index.execute(query("a", json!([]), "newneedle")).unwrap()["hits"],
                json!([])
            );
            assert_eq!(
                index.execute(query("a", json!([]), "alpha")).unwrap(),
                before
            );
        }
        assert_eq!(
            index
                .execute(query("a", json!([document(2, "newneedle")]), "newneedle"))
                .unwrap()["hits"][0]["number"],
            2
        );
    }

    #[test]
    fn drop_removes_real_ram_corpus_without_changing_other_corpus() {
        let mut index = SearchIndex::new();
        let a = index
            .execute(query("a", json!([document(1, "needle")]), "needle"))
            .unwrap();
        let b = index
            .execute(query("b", json!([document(2, "needle")]), "needle"))
            .unwrap();
        assert_eq!(a["hits"][0]["number"], 1);
        assert_eq!(b["hits"][0]["number"], 2);
        assert_eq!(index.corpora.len(), 2);
        for _ in 0..2 {
            assert_eq!(
                index
                    .execute(command(json!({"op":"drop-corpus","corpusId":"a"})))
                    .unwrap(),
                json!({"requestId":"test-request","dropped":true})
            );
            assert!(!index.corpora.contains_key("a"));
        }
        assert_eq!(index.execute(query("b", json!([]), "needle")).unwrap(), b);
        assert_eq!(
            index.execute(query("a", json!([]), "needle")).unwrap(),
            json!({"requestId":"test-request","hits":[]})
        );
        assert_eq!(
            index
                .execute(query("a", json!([document(1, "needle")]), "needle"))
                .unwrap(),
            a
        );
    }

    #[test]
    fn empty_corpus_still_checks_query_syntax_and_retires() {
        let mut index = SearchIndex::new();
        assert!(index
            .execute(query("empty", json!([]), "\"unclosed"))
            .unwrap()
            .get("error")
            .is_some());
        assert!(index.corpora.contains_key("empty"));
        index
            .execute(command(json!({"op":"drop-corpus","corpusId":"empty"})))
            .unwrap();
        assert!(index.corpora.is_empty());
    }

    #[test]
    fn current_command_is_closed_and_has_no_legacy_wire() {
        for value in [
            json!({"sessionId":"old","documents":[],"query":"a","limit":5}),
            json!({"op":"search","requestId":"r","corpusId":"a","documents":[],"query":"a","limit":5,"sessionId":"old"}),
            json!({"op":"drop-corpus","requestId":"r","corpusId":"a","documents":[]}),
            json!({"op":"drop","requestId":"r","corpusId":"a"}),
            json!({"op":"search","corpusId":"a","documents":[],"query":"a","limit":5}),
        ] {
            assert!(serde_json::from_value::<SearchCommand>(value).is_err());
        }
        let mut index = SearchIndex::new();
        assert!(index
            .execute(command(json!({"op":"drop-corpus","corpusId":""})))
            .is_err());
        assert!(index.corpora.is_empty());
    }

    #[test]
    fn every_reply_echoes_the_actual_request_identity_including_query_errors() {
        let mut index = SearchIndex::new();
        for (id, query) in [("first", "needle"), ("second", "\"unclosed")] {
            let reply = index
                .execute(
                    serde_json::from_value(json!({"op":"search","requestId":id,"corpusId":"a",
                "documents":[],"query":query,"limit":5}))
                    .unwrap(),
                )
                .unwrap();
            assert_eq!(reply["requestId"], id);
        }
        let reply = index
            .execute(
                serde_json::from_value(
                    json!({"op":"drop-corpus","requestId":"third","corpusId":"a"}),
                )
                .unwrap(),
            )
            .unwrap();
        assert_eq!(reply, json!({"requestId":"third","dropped":true}));
        assert!(index
            .execute(
                serde_json::from_value(json!({"op":"drop-corpus","requestId":"","corpusId":"a"}))
                    .unwrap()
            )
            .is_err());
    }
}
