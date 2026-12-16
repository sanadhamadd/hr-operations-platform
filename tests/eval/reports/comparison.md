# Retriever comparison (dev set)

Written by `npm run eval -- --compare` from the reports beside it; do not edit by hand. Set `dev` version `34576243f8d0`, 309 questions. Each threshold is the lowest top score at which confidently wrong FAQs stay within 1% of the questions.

| Retriever | Threshold | Recall@5 | High-band precision | High band | Wrong FAQ | Duplicates | Commit     |
| --------- | --------- | -------- | ------------------- | --------- | --------- | ---------- | ---------- |
| keyword   | 6.0998    | 86.67%   | 86.36%              | 44        | 0.97%     | 0.00%      | c84a3a3560 |
| vector    | 0.8993    | 96.25%   | 90.24%              | 82        | 0.97%     | 0.00%      | c84a3a3560 |
| hybrid    | 1.0001    | 92.92%   | none answered       | 0         | 0.00%     | 0.00%      | c84a3a3560 |

**Chosen: vector.** Hybrid is adopted only if its recall@5 beats both others without a lower high-band precision; otherwise the higher recall@5 wins, then the higher precision.

## Appendix: guards on the vector retriever's confident answers

Measured on the dev set at threshold 0.8993, commit c84a3a3560, to show what each would do. No value is chosen here: a guard is set where answers are shown, on dev data, and confirmed once on the holdout.

| Guard                    | Questions answered | Precision of those answers |
| ------------------------ | ------------------ | -------------------------- |
| none                     | 26.54%             | 90.24%                     |
| leads the second by 0.02 | 24.27%             | 94.67%                     |
| leads the second by 0.04 | 20.39%             | 96.83%                     |
| leads the second by 0.06 | 12.94%             | 95.00%                     |
| keyword search agrees    | 19.74%             | 91.80%                     |

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
