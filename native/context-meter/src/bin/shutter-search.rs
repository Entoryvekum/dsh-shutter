use std::io::{self, BufRead, Write};
use std::process::ExitCode;

#[path = "../search.rs"]
mod search;

/// One independent JSONL search process; no tokenizer, model calls, or durable index.
fn main() -> ExitCode {
    let result = (|| -> Result<(), search::SearchError> {
        if std::env::args_os().len() != 1 {
            return Err("usage: shutter-search (JSONL on stdin)".into());
        }
        let mut index = search::SearchIndex::new();
        let mut output = io::stdout().lock();
        for line in io::stdin().lock().lines() {
            let input = serde_json::from_str(&line?)?;
            let reply = index.execute(input)?;
            serde_json::to_writer(&mut output, &reply)?;
            writeln!(output)?;
            output.flush()?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(2)
        }
    }
}
