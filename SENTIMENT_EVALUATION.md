# Local sentiment evaluation

ConfQual evaluates the wording of English academic reviews and compares it with the reported review score. A difference is a prompt to inspect the review manually. The evaluation does not establish performance for other languages, full-length reviews, or real conference decisions.

The agreed targets were at least 80% balanced accuracy, at most 500 ms warm p95 latency per review, and at most 1 GiB peak resident memory on the local Mac. The fixture contains 40 labeled synthetic English excerpts, balanced between positive and negative overall assessments. It covers research methods, empirical results, formal proofs, reproducibility, and mixed praise and criticism. It contains no private review text. Balanced accuracy averages the recall of the two labels. A rules abstention counts as a miss for this benchmark.

| Measurement | Quantized MiniLM | Local rules |
| --- | --- | --- |
| Correct positive excerpts | 18 of 20 | 7 of 20 |
| Correct negative excerpts | 19 of 20 | 6 of 20 |
| Abstentions | 0 | 24 |
| Balanced accuracy | 92.5% | 32.5% |
| Warm p95 per review | 2.23 ms | 0.023 ms |
| Cold start through first prediction | 74 ms | — |
| Process peak resident memory | 169.4 MiB | — |

The MiniLM result meets all three targets on an Apple M3 running macOS arm64 and Node 22.23.2. Peak memory includes the model, native runtime, and benchmark process. The benchmark measures the rules latency in the same process. The rules scored 13 of the 16 excerpts for which they produced a label, so their main limitation on this fixture is coverage.

Run the benchmark with the verified local model bundle installed. It blocks outbound requests during evaluation and exits with an error if MiniLM misses any target.

```bash
cd backend
npm run model:setup
node scripts/evaluateSentiment.js
```

ConfQual records `minilm`, `rules`, or `rules_fallback` and a version with each evaluated review. Blank reviews remain unevaluated. An abstaining rule evaluation records the method and leaves the score empty. A failed run preserves prior scores. A chair or admin can disable analysis for an edition or retry pending and fallback results in Settings. A run interrupted before completion becomes eligible for retry after 15 minutes. Existing unversioned nonzero scores remain available.
