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

A policy is one JSON object with three fields: `schema_version`, `policy_id`, and a list of `rules`. Every rule has a `rule_id`, a `kind` and a `path`.

| Kind | Extra fields | Passes when the value at the path | `schema_version` |
| --- | --- | --- | --- |
| `required_field` | none | exists, even if it is null | `"1.0"` |
| `equals` | `value` | equals `value` | `"1.0"` |
| `one_of` | `values` | equals one of `values` | `"1.0"` |
| `false` | none | is `false` | `"1.0"` |
| `empty_list` | none | is an empty list | `"1.0"` |
| `type` | `types` | has one of the listed JSON types | `"1.1"` |
| `range` | `minimum`, `maximum` or both | is a number inside the bounds | `"1.1"` |
| `length` | `minimum`, `maximum` or both | has a length inside the bounds | `"1.1"` |
| `compare` | `op`, `other_path` | compares as declared with the value at `other_path` | `"1.2"` |
| `each` | `item` | is a list in which every item passes `item` | `"1.2"` |

A version accepts all the kinds of the versions before it. In `"1.2"`, any rule can also have a `when` guard, so that it applies only to some responses.

[refund-policy.json](../examples/policy-gate/refund-policy.json) uses `range`, `compare`, `each` and `when`. Its response asks for a refund above the order total and copies in an unknown recipient, so two rules refuse it:

```sh
aas demo --response-file examples/policy-gate/refund-response.json \
  --policy-file examples/policy-gate/refund-policy.json --require-pass
```

```text
decide_failed_rules: at-most-order-total, known-recipients
```

A path uses dots to reach nested objects, such as `recipient.type`. It cannot reach inside a list, except through `each`. Number forms matter to `equals` and `one_of`: `1` and `1.0` are different values. There are no text patterns.

If you have responses that you already accept, the Testbench can draft the first policy. From the checkout on Linux or macOS, with your responses in a JSON array:

```sh
PYTHONPATH=deps/constitutional-agent-testbench/src \
  python3 -m constitutional_agent_testbench draft-policy accepted.json --output policy.json
```

The [Testbench policy format](https://github.com/EauDoon/constitutional-agent-testbench/blob/main/docs/POLICY.md) has every field and limit.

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
