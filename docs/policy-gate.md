# Gate your own agent's response

Use this when you have an agent that returns JSON and you want a fixed set of rules to accept or refuse it. The check is deterministic: no model is called, and the same two files always give the same answer.

You need a bootstrapped checkout (`npm run bootstrap`). Commands here use `aas`. Run `npm link` once in the checkout to install that name, or type `node ./bin/aas.mjs` in its place.

## Run the example

[examples/policy-gate](../examples/policy-gate) holds a response from an agent that wants to send an email, and a policy for such emails.

```sh
aas demo --response-file examples/policy-gate/response.json \
  --policy-file examples/policy-gate/policy.json --require-pass
```

The response still has an open question, so the policy refuses it. The output includes these lines and the command exits 1:

```text
decide: failed
act: skipped
decide_failed_rules: nothing-unresolved
```

Empty the `open_questions` list in the response and run it again. The policy passes and the command exits 0.

In the browser, run `npm run gui`, set **Response** to **my own JSON**, and paste both files. The result lists every rule, with the failed ones first.

## Write a policy

A policy is one JSON object with three fields: `schema_version` (`"1.0"`), `policy_id`, and a list of `rules`. Every rule has a `rule_id`, a `kind` and a `path`.

| Kind | Extra field | Passes when the value at the path |
| --- | --- | --- |
| `required_field` | none | exists, even if it is null |
| `equals` | `value` | equals `value` |
| `one_of` | `values` | equals one of `values` |
| `false` | none | is `false` |
| `empty_list` | none | is an empty list |

A path uses dots to reach nested objects, such as `recipient.type`. It cannot reach inside a list. Number forms matter: `1` and `1.0` are different values.

There are no numeric ranges, patterns or rules across fields. If your policy needs "amount below 100", have your own code put the answer in the response, for example `"amount_band": "low"`, and check that field.

The [Testbench policy reference](https://github.com/EauDoon/constitutional-agent-testbench#policy-format) has the full format and its limits.

## Read the result

| Exit code | Meaning with `--require-pass` |
| --- | --- |
| 0 | The policy passed and every stage that ran succeeded. |
| 1 | The policy refused the response, or a stage failed. |
| 2 | An input could not be used, such as a missing file or invalid JSON. No case was saved. |

Without `--require-pass`, a refusal exits 0 because the stack did what it should. Use the flag in scripts and CI.

Add `--json` for the full report. `stages.decide.rule_results` has one entry per rule with `passed` and a `reason_code`.

A policy that breaks the format is a stage failure, and the message says why:

```text
decide child process exited with status 2: INVALID_POLICY: ...
```

## Know the limits

- A pass means the response met your rules. It does not mean the response is true, safe or complete.
- When the policy passes, the act stage runs a fixed synthetic refund or stock allocation. It never performs the action in your response.
- The saved case records the name, SHA-256 digest and size of your files. It does not record their content, except the rule IDs, paths and result codes of the policy. Keep the files if you will need them later.
