import { assert, describe, it } from "@effect/vitest";

import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  webhookExpressionResolver,
} from "../../scheduledTasks/webhookTemplate.ts";

const VALUE = "opaque-value";

describe("a login value in a webhook's query or headers", () => {
  it.each(["cookie", "sessionCookie", "pwd", "dbpwd", "pass", "userpass", "passwd", "passphrase"])(
    "is withheld from the log and the prompt: %s",
    (name) => {
      const query = `${name}=${VALUE}&project=docs`;
      const headers = { [`x-${name}`.toLowerCase()]: VALUE, "x-project": "docs" };
      assert.strictEqual(redactQuery(query), `${name}=[redacted]&project=docs`);
      assert.deepStrictEqual(Object.values(redactHeaders(headers)), ["[redacted]", "docs"]);

      const { prompt } = renderWebhookPrompt(
        "{{request}} {{query}} {{headers}}",
        { method: "POST", path: "/hook", query, headers, bodyText: "" },
        "id",
      );
      assert.notInclude(prompt, VALUE);
      assert.include(prompt, "project=docs");
    },
  );

  it.each(["{{query}}", "{{headers}}", "{{request}}"])(
    "never makes two deliveries look like one to a duplicate key or a filter: %s",
    (template) => {
      const keyFor = (id: string) => {
        const request = {
          method: "POST",
          path: "/hook",
          query: `passengerId=${id}`,
          headers: { "x-passenger": id },
          bodyText: "",
        };
        const value = webhookExpressionResolver(request)(template.slice(2, -2));
        assert.include(JSON.stringify(value), id);
        return renderWebhookPrompt(template, request, "", true).prompt;
      };
      assert.notStrictEqual(keyFor("123"), keyFor("456"));
    },
  );

  it("leaves a link in the body as it came", () => {
    const bodyText = "Join: https://meet.example.com/j/1?pwd=meeting-code\nPasscode: 123456";
    const request = { method: "POST", path: "/hook", query: "", headers: {}, bodyText };
    assert.include(renderWebhookPrompt("{{request}}", request, "id").prompt, bodyText);
    assert.include(renderWebhookPrompt("{{body}}", request, "id").prompt, bodyText);
  });

  it("still reaches a prompt that asks for it by name", () => {
    const request = {
      method: "POST",
      path: "/hook",
      query: `sessionCookie=${VALUE}`,
      headers: {},
      bodyText: "",
    };
    assert.include(renderWebhookPrompt("{{query.sessionCookie}}", request, "id").prompt, VALUE);
  });
});
