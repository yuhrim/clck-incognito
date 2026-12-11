(() => {
    if (window.__clckIncognitoInstalled) return;
    window.__clckIncognitoInstalled = true;

    // Новая логика: клик НЕ перехватываем и НЕ отменяем. Ссылка clck.ru
    // уходит в обычном режиме и приводит на нужный сайт, а background.js
    // забирает уже прямую ссылку из цепочки редиректов, чистит её и
    // открывает в инкогнито, закрывая обычную вкладку.
    // Здесь только сообщаем background, что клик был по clck-ссылке,
    // чтобы он знал, какую вкладку считать началом цепочки.
    function getClckLink(target) {
        const element = target instanceof Element
            ? target
            : target?.parentElement;

        const link = element?.closest("a[href]");
        if (!link) return null;

        try {
            const url = new URL(link.href, location.href);

            if (url.protocol !== "http:" && url.protocol !== "https:") {
                return null;
            }

            // Обёртка href.li/?https://clck.ru/... : настоящий адрес
            // ссылки — clck-ссылка, спрятанная после "?" у href.li.
            if (url.hostname === "href.li") {
                const inner = url.href.slice(url.href.indexOf("?") + 1).split("#")[0];
                let decoded = inner;
                try { decoded = decodeURIComponent(inner); } catch { /* как есть */ }
                try {
                    const innerUrl = new URL(decoded, location.href);
                    if (
                        innerUrl.hostname === "clck.ru" ||
                        innerUrl.hostname.endsWith(".clck.ru")
                    ) {
                        return innerUrl.href;
                    }
                } catch { /* не ссылка */ }
                return null;
            }

            if (
                url.hostname !== "clck.ru" &&
                !url.hostname.endsWith(".clck.ru")
            ) {
                return null;
            }

            return url.href;
        } catch {
            return null;
        }
    }

    function noteClckClick(event) {
        const url = getClckLink(event.target);
        if (!url) return;

        // preventDefault/stopPropagation НЕ вызываем: обычный переход
        // нужен, чтобы короткая ссылка развернулась в прямую.
        try {
            chrome.runtime.sendMessage({ action: "clckClicked", url });
        } catch { /* страница могла уже выгружаться */ }
    }

    document.addEventListener("click", noteClckClick, true);
    document.addEventListener("auxclick", noteClckClick, true);
})();
