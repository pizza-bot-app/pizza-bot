import { expect, it } from "vitest";
import { UnavailableChatModel } from "./unavailable-chat-model.js";

it("explains itself even after an agent binds tools", async () => {
  await expect(new UnavailableChatModel("Connect a provider").bindTools().invoke("hi")).rejects.toThrow(
    "Connect a provider",
  );
});
