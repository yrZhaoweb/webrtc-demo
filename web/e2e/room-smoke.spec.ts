import { expect, test } from "@playwright/test";

test.describe("Aves demo E2E (real multi-peer WebRTC)", () => {
  test("shows SDK versions on the home screen", async ({ page }) => {
    await page.goto("/");

    await expect(page.getByRole("heading", { name: "WebRTC 实时协作室" })).toBeVisible();
    await expect(page.getByTestId("sdk-version-badges")).toContainText("aves-core 1.2.0");
    await expect(page.getByTestId("sdk-version-badges")).toContainText("aves-node 1.2.0");
  });

  test("can create a room, keep clean URL without userId, and toggle diagnostics drawer", async ({ page }) => {
    const metricsResponse = await page.request.get("http://127.0.0.1:8080/metrics");
    expect(metricsResponse.ok()).toBe(true);
    await expect(metricsResponse.json()).resolves.toEqual(
      expect.objectContaining({
        storage: "memory",
        participants: expect.any(Number),
      }),
    );

    await page.goto("/");
    await page.getByRole("tab", { name: "创建房间" }).click();
    await page.getByPlaceholder("请输入您的名字").fill("Playwright");
    await page.getByRole("button", { name: "确认创建" }).click();

    await expect(page.getByTestId("room-tools")).toBeVisible();
    // Clean URL must never leak userId/userName query parameters
    expect(new URL(page.url()).search).toBe("");
    // Diagnostics console is collapsed by default so it does not crowd the primary workspace
    await expect(page.getByTestId("validation-console")).toBeHidden();

    // Expanding diagnostics drawer shows full 1.2.0 diagnostics
    await page.getByTestId("diagnostics-toggle").click();
    await expect(page.getByTestId("validation-console")).toBeVisible();
    await expect(page.getByText("aves-core 1.2.0")).toBeVisible();
    await expect(page.getByText("aves-node 1.2.0")).toBeVisible();
  });

  test("establishes real two-browser WebRTC P2P chat, backpressured file transfer, and bidirectional video", async ({
    browser,
  }) => {
    test.setTimeout(60_000);

    const aliceContext = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    const bobContext = await browser.newContext({
      permissions: ["camera", "microphone"],
    });

    const alicePage = await aliceContext.newPage();
    const bobPage = await bobContext.newPage();

    try {
      // 1. Alice creates a room
      await alicePage.goto("/");
      await alicePage.getByRole("tab", { name: "创建房间" }).click();
      await alicePage.getByPlaceholder("请输入您的名字").fill("Alice");
      await alicePage.getByRole("button", { name: "确认创建" }).click();
      await expect(alicePage.getByTestId("room-tools")).toBeVisible();

      const aliceUrl = new URL(alicePage.url());
      const roomPath = aliceUrl.pathname;
      expect(roomPath).toMatch(/^\/room\/room-/);
      expect(aliceUrl.search).toBe("");

      // 2. Bob joins the same room in an independent browser context
      await bobPage.goto(roomPath);
      await bobPage.getByPlaceholder("请输入您的名字").fill("Bob");
      await bobPage.getByRole("button", { name: "加入房间" }).click();
      await expect(bobPage.getByTestId("room-tools")).toBeVisible();

      // Open diagnostics drawer on both sides to verify real WebRTC connected state
      await alicePage.getByTestId("diagnostics-toggle").click();
      await bobPage.getByTestId("diagnostics-toggle").click();

      // Wait for real WebRTC PeerConnection + DataChannel handshake to complete
      await expect(alicePage.getByTestId("participants-panel")).toContainText("Bob", {
        timeout: 15_000,
      });
      await expect(bobPage.getByTestId("participants-panel")).toContainText("Alice", {
        timeout: 15_000,
      });
      await expect(alicePage.getByTestId("validation-console")).toContainText("connected", {
        timeout: 15_000,
      });
      await expect(bobPage.getByTestId("validation-console")).toContainText("connected", {
        timeout: 15_000,
      });

      // Collapse diagnostics drawer before verifying clean collaboration UX
      await alicePage.getByTestId("diagnostics-toggle").click();
      await bobPage.getByTestId("diagnostics-toggle").click();

      // 3. Bidirectional P2P chat over DataChannel
      await alicePage.getByTestId("message-input").fill("Hello Bob over real WebRTC!");
      await alicePage.getByTestId("send-message").click();
      await expect(bobPage.getByTestId("message-list")).toContainText(
        "Hello Bob over real WebRTC!",
        { timeout: 10_000 },
      );

      await bobPage.getByTestId("message-input").fill("Hi Alice, P2P confirmed!");
      await bobPage.getByTestId("send-message").click();
      await expect(alicePage.getByTestId("message-list")).toContainText(
        "Hi Alice, P2P confirmed!",
        { timeout: 10_000 },
      );

      // 4. Real P2P chunked file transfer (512 KiB payload exercising backpressure + SHA-256 verification)
      const payload = Buffer.alloc(512 * 1024, 0x61);
      await alicePage.getByTestId("file-input").setInputFiles({
        name: "e2e-512kb.bin",
        mimeType: "application/octet-stream",
        buffer: payload,
      });
      await alicePage.getByTestId("send-file").click();

      await expect(alicePage.getByTestId("transfer-list")).toContainText("e2e-512kb.bin", {
        timeout: 15_000,
      });
      await expect(bobPage.getByTestId("transfer-list")).toContainText("e2e-512kb.bin", {
        timeout: 20_000,
      });
      await expect(bobPage.getByTestId("transfer-list")).toContainText("100%", {
        timeout: 20_000,
      });

      // 5. Bidirectional video (verifies Unified Plan Answer-side transceiver fix in real Chromium!)
      await alicePage.getByTestId("video-toggle").click();
      await bobPage.getByTestId("video-toggle").click();

      // Both Offerer AND Answerer must receive the remote peer's video element with a live stream
      await expect(alicePage.locator('[data-testid^="remote-video-"] video')).toHaveCount(1, {
        timeout: 15_000,
      });
      await expect(bobPage.locator('[data-testid^="remote-video-"] video')).toHaveCount(1, {
        timeout: 15_000,
      });

      const aliceRemoteVideoReady = await alicePage
        .locator('[data-testid^="remote-video-"] video')
        .first()
        .evaluate((video: HTMLVideoElement) => {
          const stream = video.srcObject as MediaStream | null;
          return Boolean(stream && stream.getVideoTracks().some((t) => t.readyState === "live"));
        });
      const bobRemoteVideoReady = await bobPage
        .locator('[data-testid^="remote-video-"] video')
        .first()
        .evaluate((video: HTMLVideoElement) => {
          const stream = video.srcObject as MediaStream | null;
          return Boolean(stream && stream.getVideoTracks().some((t) => t.readyState === "live"));
        });

      expect(aliceRemoteVideoReady).toBe(true);
      expect(bobRemoteVideoReady).toBe(true);

      // 6. Turning off remote video removes the video element cleanly (no frozen black frame!)
      await bobPage.getByTestId("video-toggle").click();
      await expect(alicePage.locator('[data-testid^="remote-video-"] video')).toHaveCount(0, {
        timeout: 10_000,
      });
    } finally {
      await aliceContext.close();
      await bobContext.close();
    }
  });

  test("supports password-protected room creation and rejects wrong password with retry prompt", async ({
    browser,
  }) => {
    const hostContext = await browser.newContext();
    const guestContext = await browser.newContext();
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();

    try {
      await hostPage.goto("/");
      await hostPage.getByPlaceholder("请输入您的名字").fill("Host");
      await hostPage.getByRole("button", { name: /高级设置/ }).click();
      await hostPage.getByLabel("房间密码（可选）").fill("secret-123");
      await hostPage.getByRole("button", { name: "确认创建" }).click();
      await expect(hostPage.getByTestId("room-tools")).toBeVisible();

      const roomPath = new URL(hostPage.url()).pathname;

      // Guest attempts to join with wrong password
      await guestPage.goto(roomPath);
      await guestPage.getByPlaceholder("请输入您的名字").fill("Guest");
      await guestPage.getByLabel("房间密码（如房间已加密）").fill("wrong-pw");
      await guestPage.getByRole("button", { name: "加入房间" }).click();
      await expect(guestPage.getByRole("alert")).toContainText("房间密码错误");

      // Guest retries with correct password and enters cleanly
      await guestPage.getByLabel("房间密码（如房间已加密）").fill("secret-123");
      await guestPage.getByRole("button", { name: "加入房间" }).click();
      await expect(guestPage.getByTestId("participants-panel")).toContainText("Host", {
        timeout: 15_000,
      });
    } finally {
      await hostContext.close();
      await guestContext.close();
    }
  });
});
