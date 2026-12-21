import { test, expect } from "@playwright/test";
import { COSMETICS } from "../../src/lib/cosmetics";
import { themeForItem } from "../../src/lib/theme";

// Exercise every dark theme in the shop, including future additions.
for (const item of COSMETICS.filter(
  (i) => i.kind === "theme" && i.tone === "dark",
)) {
  test(`${item.name}: friends and home hero inherit the active palette`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/continue-watching" || path === "/api/friends/activity")
        return route.fulfill({ json: [] });
      const json =
        path === "/api/auth/session"
          ? {
              user: { id: "palette", username: "tester" },
              expires: "2099-01-01",
            }
          : path === "/api/site-theme"
            ? { theme: item.id }
            : path === "/api/friendships"
              ? { friends: [], incomingRequests: [] }
              : path === "/api/home"
                ? {
                    heroSlides: [
                      {
                        id: 1,
                        title: "Фильм",
                        kind: "movie",
                        backdropUrl: "/branding/episyhub-icon.webp",
                      },
                    ],
                    recentOnline: [],
                    universes: [],
                    directors: [],
                  }
                : { items: [] };
      return route.fulfill({ json });
    });
    const theme = themeForItem(item.id)!;
    await page.goto("/friends");
    await expect(page.locator("html")).toHaveAttribute(
      "data-site-theme",
      theme,
    );
    const bg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    );
    const input = page.getByPlaceholder("Поиск среди друзей");
    await expect(input).toHaveCSS("background-color", bg);
    await expect(page.locator(".friends-page")).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute(
      "data-site-theme",
      theme,
    );
    await expect(page.locator(".home-hero")).toHaveCSS("background-color", bg);
    for (const [layer, opacity] of [
      ["side", 96],
      ["bottom", 35],
    ] as const) {
      const shade = page.locator(".home-hero-shade-" + layer);
      const expected = await page.evaluate((percent) => {
        const probe = document.createElement("div");
        probe.style.backgroundColor = `color-mix(in srgb,var(--bg) ${percent}%,transparent)`;
        document.body.append(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      }, opacity);
      expect(
        await shade.evaluate((el) => getComputedStyle(el).backgroundImage),
      ).toContain(expected);
    }
  });
}
