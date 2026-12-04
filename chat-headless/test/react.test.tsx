/** @vitest-environment jsdom */
/**
 * React compatibility: the package ships no React code, but its units must be
 * consumable from React through `effector-react/scope` without leaking state
 * between scopes. These tests use an unmodified consumer component.
 */
import { fork, scopeBind } from "effector";
import { Provider, useUnit } from "effector-react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createChatBot } from "../src/index";
import { chat, createFakeApi, tick } from "./fake-api";

afterEach(cleanup);

const setup = () => {
  const fake = createFakeApi({ chats: [chat("a")] });
  const bot = createChatBot(fake.api);
  const scope = fork({
    values: [
      [bot.$chats, [chat("a")]],
      [bot.$currentChatId, "a"],
    ],
  });
  return { fake, bot, scope };
};

type Bot = ReturnType<typeof setup>["bot"];

function Chat({ bot, label }: { bot: Bot; label: string }) {
  const messages = useUnit(bot.$messages);
  const busy = useUnit(bot.$isBusy);
  const submit = useUnit(bot.messageSubmitted);

  return (
    <div>
      <span data-testid={`count-${label}`}>{messages.length}</span>
      <span data-testid={`busy-${label}`}>{busy ? "yes" : "no"}</span>
      <ul>
        {messages.map((message) => (
          <li key={message.id}>{message.text}</li>
        ))}
      </ul>
      <button
        data-testid={`send-${label}`}
        onClick={() => submit({ text: "hi" })}
      >
        send
      </button>
    </div>
  );
}

describe("react compatibility", () => {
  it("renders stores and dispatches events through the current scope", async () => {
    const { bot, scope } = setup();
    render(
      <Provider value={scope}>
        <Chat bot={bot} label="one" />
      </Provider>,
    );

    expect(screen.getByTestId("count-one").textContent).toBe("0");

    await act(async () => {
      fireEvent.click(screen.getByTestId("send-one"));
      await tick();
    });

    expect(screen.getByTestId("count-one").textContent).toBe("1");
    expect(screen.getByTestId("busy-one").textContent).toBe("yes");
    expect(screen.getByText("hi")).toBeTruthy();

    await act(async () => {
      scopeBind(bot.assistantReplied, { scope })({
        chatId: "a",
        text: "hello",
      });
      await tick();
    });

    expect(screen.getByTestId("count-one").textContent).toBe("2");
    expect(screen.getByTestId("busy-one").textContent).toBe("no");
    expect(screen.getByText("hello")).toBeTruthy();
  });

  it("keeps two rendered scopes isolated", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const bot = createChatBot(fake.api);
    const makeScope = () =>
      fork({
        values: [
          [bot.$chats, [chat("a")]],
          [bot.$currentChatId, "a"],
        ],
      });
    const a = makeScope();
    const b = makeScope();

    render(
      <>
        <Provider value={a}>
          <Chat bot={bot} label="a" />
        </Provider>
        <Provider value={b}>
          <Chat bot={bot} label="b" />
        </Provider>
      </>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("send-a"));
      await tick();
    });

    expect(screen.getByTestId("count-a").textContent).toBe("1");
    expect(screen.getByTestId("count-b").textContent).toBe("0");
  });
});
