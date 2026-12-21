"use client";
import { cosmeticItem, type CosmeticItem } from "@/lib/cosmetics";
import { applyTheme, themeForItem } from "@/lib/theme";
import { useEffect, useRef, useState } from "react";
export default function PromoCodeForm({
  onRedeemed,
}: {
  onRedeemed: () => void;
}) {
  const [code, setCode] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const lock = useRef(false);
  const [gift, setGift] = useState<CosmeticItem>();
  useEffect(() => {
    if (location.hash === "#promo-code")
      document.getElementById("promo-code")?.focus();
  }, []);
  async function equip(item: CosmeticItem) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/cosmetics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "equip", itemId: item.id }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw Error();
      const theme = themeForItem(item.id);
      if (theme) applyTheme(theme);
      window.dispatchEvent(new Event("cosmetics-updated"));
      setMessage(theme ? "Тема применена" : "Рамка применена");
      setGift(undefined);
    } catch {
      setError("Не удалось применить оформление. Оно сохранено в коллекции.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="promo-code-panel" aria-labelledby="promo-heading">
      <div>
        <h2 id="promo-heading">Есть промокод?</h2>
        <p>Получите попкорны, тему или рамку</p>
      </div>
      <form
        aria-label="Активация промокода"
        onSubmit={async (event) => {
          event.preventDefault();
          if (lock.current || !code.trim()) return;
          lock.current = true;
          setBusy(true);
          setError("");
          setMessage("");
          setGift(undefined);
          try {
            const response = await fetch("/api/promo-codes/redeem", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ code: code.trim() }),
              signal: AbortSignal.timeout(15000),
            });
            const result = await response.json();
            if (!response.ok)
              throw new Error(
                result.error || "Не удалось активировать промокод",
              );
            const item = cosmeticItem(result.itemId);
            if (item) {
              setGift(item);
              setMessage(
                `${item.kind === "theme" ? "Тема" : "Рамка"} «${item.name}» добавлена в коллекцию`,
              );
              setCode("");
              window.dispatchEvent(new Event("cosmetics-updated"));
              return;
            }
            setMessage(
              `Промокод активирован: +${result.amount} 🍿. Баланс: ${result.balance} 🍿.`,
            );
            setCode("");
            window.dispatchEvent(new Event("popcorn-updated"));
            onRedeemed();
          } catch (error) {
            setError(
              error instanceof Error && error.name === "Error"
                ? error.message
                : "Не удалось подтвердить активацию. Проверьте баланс или коллекцию перед повторной попыткой.",
            );
          } finally {
            lock.current = false;
            setBusy(false);
          }
        }}
      >
        <label className="sr-only" htmlFor="promo-code">
          Промокод
        </label>
        <input
          id="promo-code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="Введите промокод"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={64}
          disabled={busy}
        />
        <button type="submit" disabled={busy || !code.trim()}>
          {busy ? "Проверяем…" : "Активировать"}
        </button>
      </form>
      {error && (
        <p className="promo-code-feedback" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="promo-code-feedback" role="status">
          {message}
        </p>
      )}
      {gift && (
        <button type="button" disabled={busy} onClick={() => void equip(gift)}>
          {gift.kind === "theme" ? "Применить тему" : "Надеть рамку"}
        </button>
      )}
    </section>
  );
}
