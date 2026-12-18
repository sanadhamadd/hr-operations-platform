# 0003: Answers are not generated until they pass these gates

- **Status:** Accepted for now: generation is off. Switching it on is the owner's decision, once every gate below
  is met.
- **Scope:** whether a language model writes or rewords the answers the ask box shows.

## Context

The ask box answers a question with stored, published text only: the FAQ's answer and the policy passages it
cites, each checked on the server against what the asker may read. Nothing is paraphrased or summarised, so every
word an employee sees was written and published by HR.

A model could make answers shorter or join several passages together, but it could also state something no
policy says, cite a passage that does not support it, or repeat text from a source the asker may not read. HR
answers carry weight: a wrong answer about leave, pay or a disciplinary rule can cause real harm.

## Decision

Generation stays off. `src/lib/answers/generation.ts` holds a typed setting, `{ enabled: false }`, and an answer
generator interface whose only implementation generates nothing. The setting is checked when the module loads:
switched on with no provider, importing the module throws an error that says why. The ask path imports it:
`src/lib/data/internal/ask-runner.ts` imports the module when it loads and hands each evidence answer it builds to
the disabled generator, whose empty result is not used. So the server cannot load the ask path with generation
switched on and no provider. No environment variable can switch it on,
and the module contains no provider package, key, endpoint or network code; a test checks each of these.

## Gates before it is switched on

1. **Every generated sentence is supported.** A server check matches each sentence to a cited passage the asker
   may read, at the version cited. A sentence that is not supported is removed, and an answer that loses its
   support falls back to the stored text.
2. **The answer evaluation passes on generated answers.** On the labelled answer set, generated answers keep
   unsupported citations and audience leaks at zero, and do no worse than stored answers on citation precision
   and recall and on knowing when to ask for a rephrase or refuse.
3. **A cost cap with a hard stop.** A daily spending limit is set in advance; at the limit, generation stops and
   answers fall back to stored text. Every call is counted.
4. **The provider and its data handling are reviewed.** What leaves the platform (the question and the cited
   passages, never an employee's name or id), where it is processed, how long it is kept, and whether it is used
   for training, all agreed in writing.
5. **The owner approves it,** with the results of gates 1 to 4 in front of them, and it is switched on in a
   reviewed change, never by configuration alone.

Until then, the evidence answer is the answer.

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
