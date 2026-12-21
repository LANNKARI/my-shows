import { test, expect } from "@playwright/test";
for (const width of [320, 390, 1440])
  test(`friends overview, plans, search and requests at ${width}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 950 });
    const friend = {
      id: "a",
      username: "gab_test",
      name: "Арсен",
      avatarUrl: null,
    };
    const second = {
      ...friend,
      id: "b",
      username: "test_max",
      name: "Максим",
    };
    const target = { ...friend, id: "c", username: "new", name: "Ирина" };
    let friends = [friend, second],
      sent = false,
      incoming = true,
      planned = false;
    const activity = [friend, second].map((user, i) => ({
      user,
      title: {
        id: 123 + i,
        name: i ? "Начало" : "Дом Дракона",
        year: "2010",
        kind: i ? "movie" : "series",
        posterUrl: "/backgrounds/doom.svg",
      },
      progress: { watched: 14, total: 18 },
      episode: { season: 2, episode: 4, watchedAt: new Date().toISOString() },
      inLibrary: i === 1,
    }));
    await page.route("**/api/**", (route) => {
      const req = route.request(),
        url = new URL(req.url());
      let json: unknown = {};
      switch (url.pathname) {
        case "/api/auth/session":
          json = {
            user: { id: "viewer", username: "viewer" },
            expires: "2099-01-01",
          };
          break;
        case "/api/site-theme":
          json = { theme: "theme-doom" };
          break;
        case "/api/friends/activity":
          json = activity.filter((a) => friends.includes(a.user));
          break;
        case "/api/users/search":
          json = [
            { ...target, friendshipStatus: sent ? "pending_sent" : "none" },
          ];
          break;
        case "/api/user-shows":
          expect(req.postDataJSON()).toEqual({
            showId: 123,
            status: "planned",
            onlyIfMissing: true,
          });
          planned = true;
          json = { item: { status: "planned" } };
          break;
        case "/api/friendships":
          if (req.method() === "POST") {
            const body = req.postDataJSON();
            if (body.action === "request") sent = true;
            if (body.action === "accept") {
              incoming = false;
              friends.push({ ...target, id: "d", username: "test" });
            }
          } else if (req.method() === "DELETE") {
            if (url.searchParams.get("relation") === "pending_sent")
              sent = false;
            else
              friends = friends.filter(
                (f) => f.id !== url.searchParams.get("userId"),
              );
          }
          json = {
            friends,
            incomingRequests: incoming
              ? [{ user: { ...target, id: "d", username: "test" } }]
              : [],
            outgoingRequests: sent ? [{ user: target }] : [],
          };
          break;
      }
      return route.fulfill({ json });
    });
    await page.goto("/friends");
    const main = page.locator(".friends-page");
    const button = (name: string) =>
      main.getByRole("button", { name, exact: true });
    await expect(main.getByText("14 из 18 серий")).toBeVisible();
    await expect(main.getByText("Начало")).toHaveAttribute(
      "href",
      "/show/124?type=movie",
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({ path: info.outputPath("overview.png") });
    await button("Добавить «Дом Дракона» в планы").click();
    await expect(
      main.getByRole("link", { name: "Открыть трекер «Дом Дракона»" }),
    ).toHaveAttribute("href", "/library/123");
    expect(planned).toBe(true);
    const filter = main.getByPlaceholder("Поиск среди друзей");
    await filter.fill("@gab");
    await expect(main.locator("aside").getByText("Максим")).toHaveCount(0);
    await filter.clear();
    await button("Найти друзей").click();
    await main.getByRole("dialog").locator("input").fill("@new");
    await button("Добавить").click();
    await expect(button("Отменить заявку")).toBeVisible();
    await page.keyboard.press("Escape");
    await button("Отправленные").click();
    await button("Отменить заявку").click();
    await expect(main.getByText("Нет отправленных заявок")).toBeVisible();
    await main.getByRole("button", { name: /^Заявки/ }).click();
    await button("Принять").click();
    await expect(main.getByText("Нет входящих заявок")).toBeVisible();
    await button("Обзор").click();
    await button("Действия с @gab_test").click();
    await button("Удалить из друзей").click();
    await button("Отмена").click();
    expect(friends.length).toBe(3);
    await button("Действия с @gab_test").click();
    await button("Удалить из друзей").click();
    await button("Удалить").click();
    await expect(main.getByText("@gab_test")).toHaveCount(0);
  });
