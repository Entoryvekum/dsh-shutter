# Unified DeepSeek measurement baseline

All generation models use this one DeepSeek V4.1 template/tokenizer baseline.
The generation provider never selects a tokenizer. Runtime uses local files.

- Recipe source: <https://github.com/deepseek-ai/deepseek-recipe>
- Recipe revision: `8cadfede7063c896b944e7bae05daa3549ae97ea`
- Source file: `static/tokenizers/v41/tokenizer.json`
- SHA-256: `81f64d1248a68ce3663e07ab3ee48b851e5df0e32d27cb98e4c9a268151e8d99`
- Upstream comparison revision: `6821d6ad3681a4b137b066b76094fa82ebd0a380`
- Upstream model: DeepSeek-V4-Flash-Vision-Exp
- Recipe's only tokenizer modification: token 129264 becomes `<｜image｜>`
  with `special=true`. This batch rejects images and files.

On 2026-10-07 the recipe file was also compared with the current official
[DeepSeek-V4.1-Flash tokenizer](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/blob/2cba9e42aa026125f3ed06c6d98c1db82f7ca027/tokenizer.json),
model revision `2cba9e42aa026125f3ed06c6d98c1db82f7ca027`.
Every parsed field matches except that same token 129264. This checks the
current model's tokenizer vocabulary; it does not verify API usage or image
token accounting. DeepSeek V4.1 Flash supports images, but this executable
currently measures only text and function tools.

Provenance is recorded in the pinned recipe's
[`static/tokenizers/v41/README.md`](https://github.com/deepseek-ai/deepseek-recipe/blob/8cadfede7063c896b944e7bae05daa3549ae97ea/static/tokenizers/v41/README.md).
The upstream MIT notice is retained in [LICENSE](LICENSE).

The executable embeds the approved bytes for an exact comparison with the
explicitly supplied file before loading it. A different file fails startup;
there is no automatic model detection, download, or baseline update.
