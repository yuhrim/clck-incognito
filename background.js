"use strict";

// ---------------------------------------------------------------------------
// Новая логика (v1.2+, href.li поддержан с v1.3):
//   1. Клик по ссылке clck.ru НЕ перехватывается: ссылка как обычно уходит
//      в обычном режиме (clck.ru -> 302 -> sba.yandex.ru/redirect?url=...).
//      Обёртка href.li/?https://clck.ru/... распознаётся как начало той же
//      цепочки (href.li отдаёт HTML с meta-refresh/JS на clck.ru).
//   2. Расширение следит за этой цепочкой переходов в обычной вкладке,
//      берёт уже прямую ссылку из параметра ?url= sba.yandex.ru
//      (запасной путь — финальный URL с параметром clckid).
//   3. Из прямой ссылки убирается идентификатор clckid.
//   4. Чистая ссылка открывается в инкогнито (прежний механизм сохранён),
//      а обычная вкладка с редиректом закрывается.
// ---------------------------------------------------------------------------

const CHAIN_TTL_MS = 60_000;

function isClckHost(hostname) {
    return hostname === "clck.ru" || hostname.endsWith(".clck.ru");
}

// href.li/?<адрес> — обёртка отсылки без реферера: сам href.li отдаёт
// HTML с meta-refresh/JS на вложенный адрес, а не HTTP-редирект.
// Достаёт вложенный адрес из href.li/?https://clck.ru/XXX (в т.ч. закодированный).
function unwrapHrefLi(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return null;
    }
    if (url.hostname !== "href.li") return null;

    const qIndex = rawUrl.indexOf("?");
    if (qIndex < 0) return null;
    let inner = rawUrl.slice(qIndex + 1).split("#")[0];
    try {
        inner = decodeURIComponent(inner);
    } catch { /* останется как есть */ }
    return /^https?:\/\//i.test(inner) ? inner : null;
}

function isClckUrl(rawUrl) {
    try {
        return isClckHost(new URL(rawUrl).hostname);
    } catch {
        return false;
    }
}

// Убирает параметр clckid (идентификатор clck.ru) из query; остальное не трогает.
function stripClckId(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;

    for (const key of [...url.searchParams.keys()]) {
        if (key.toLowerCase() === "clckid") url.searchParams.delete(key);
    }
    return url.href;
}

function hasClckId(rawUrl) {
    try {
        const url = new URL(rawUrl);
        for (const key of url.searchParams.keys()) {
            if (key.toLowerCase() === "clckid") return true;
        }
    } catch { /* ignore */ }
    return false;
}

// На sba.yandex.ru/redirect?url=<encoded> прямая ссылка лежит в параметре url.
function extractSbaTarget(rawUrl) {
    try {
        const url = new URL(rawUrl);
        if (url.hostname !== "sba.yandex.ru") return null;
        if (!url.pathname.startsWith("/redirect")) return null;
        return url.searchParams.get("url");
    } catch {
        return null;
    }
}

// --- Прежний механизм открытия в инкогнито (без изменений по смыслу) ---
async function openInIncognito(url) {
    const windows = await chrome.windows.getAll({
        populate: true,
        windowTypes: ["normal"]
    });

    const incognitoWindow = windows.find(win => win.incognito);

    if (incognitoWindow) {
        await chrome.tabs.create({
            windowId: incognitoWindow.id,
            url,
            active: true
        });
        await chrome.windows.update(incognitoWindow.id, { focused: true });
    } else {
        await chrome.windows.create({
            url,
            incognito: true,
            focused: true
        });
    }
}

// --- Состояние цепочек переходов ---
// tabId -> deadline (метка времени), задля вкладок, прошедших clck.ru
// или помеченных кликом по clck-ссылке. Живёт только в памяти SW:
// цепочка редиректов занимает миллисекунды, SW в это время не засыпает.
const chainTabs = new Map();
// tabId, для которых прямая ссылка уже отправлена в инкогнито (антидубль).
const handledTabs = new Set();

function pruneExpired(now) {
    for (const [tabId, deadline] of chainTabs) {
        if (deadline < now) chainTabs.delete(tabId);
    }
}

function markChain(tabId, now) {
    chainTabs.set(tabId, now + CHAIN_TTL_MS);
}

function inChain(tabId, now) {
    const deadline = chainTabs.get(tabId);
    return deadline !== undefined && deadline >= now;
}

async function transformTab(tabId, directUrl) {
    if (handledTabs.has(tabId)) return;
    handledTabs.add(tabId); // помечаем до await, чтобы дубль-события не плодили вкладки

    const cleanUrl = stripClckId(directUrl);
    if (!cleanUrl) {
        console.warn("[Clck Incognito] Не удалось разобрать прямую ссылку:", directUrl);
        return;
    }

    try {
        await openInIncognito(cleanUrl);
    } catch (error) {
        console.error("[Clck Incognito] Не удалось открыть в инкогнито:", error);
        handledTabs.delete(tabId);
        return; // обычную вкладку оставляем в покое, если инкогнито не вышло
    }

    try {
        await chrome.tabs.remove(tabId);
    } catch { /* вкладка могла уже закрыться сама */ }
    chainTabs.delete(tabId);
}

// Клик по clck-ссылке (content.js): просто помечаем вкладку-источник.
// Сам переход не блокируем — он нужен, чтобы получить прямую ссылку.
chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.action !== "clckClicked") return;
    const tabId = sender?.tab?.id;
    if (typeof tabId === "number" && !sender.tab.incognito) {
        markChain(tabId, Date.now());
    }
});

// Обрабатывает один увиденный URL обычной вкладки. Вызывается и из
// tabs.onUpdated, и из webNavigation.onBeforeNavigate: промежуточные
// серверные редиректы (clck.ru -> sba -> финал) в пределах одной
// навигации tabs.onUpdated может пропускать/склеивать, а
// onBeforeNavigate срабатывает на каждый хоп — на нём и держится путь
// href.li -> clck.ru -> sba, где href.li это meta-refresh, а не 302.
function handleObservedUrl(tabId, url) {
    if (!url || handledTabs.has(tabId)) return;

    const now = Date.now();
    pruneExpired(now);

    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return;
    }

    // Шаг 0: обёртка href.li/?https://clck.ru/... — начало цепочки.
    const hrefLiTarget = unwrapHrefLi(url);
    if (hrefLiTarget && isClckUrl(hrefLiTarget)) {
        markChain(tabId, now);
        return;
    }

    // Шаг 1 цепочки: обычная вкладка зашла на саму короткую ссылку.
    if (isClckHost(parsed.hostname)) {
        markChain(tabId, now);
        return;
    }

    if (!inChain(tabId, now)) return;

    // Шаг 2: sba.yandex.ru/redirect?url=<прямая ссылка с clckid> — основной путь.
    const sbaTarget = extractSbaTarget(url);
    if (sbaTarget) {
        transformTab(tabId, sbaTarget);
        return;
    }

    // Запасной путь: шаг sba пропущен, вкладка сразу оказалась на финальном
    // адресе с clckid (например, редирект склеился браузером).
    if (hasClckId(url)) {
        transformTab(tabId, url);
    }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (tab?.incognito) return; // в инкогнито ничего не делаем, иначе зацикливание
    handleObservedUrl(tabId, changeInfo.url || tab?.url);
});

if (chrome.webNavigation?.onBeforeNavigate) {
    chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
        if (details.frameId !== 0) return;
        // У onBeforeNavigate нет флага incognito — проверяем саму вкладку.
        try {
            const tab = await chrome.tabs.get(details.tabId);
            if (tab?.incognito) return;
        } catch {
            return; // вкладка уже закрыта
        }
        handleObservedUrl(details.tabId, details.url);
    });
}

chrome.tabs.onRemoved.addListener((tabId) => {
    chainTabs.delete(tabId);
    handledTabs.delete(tabId);
});

// Для юнит-проверок вне браузера; в MV3 service worker module не определён.
if (typeof module !== "undefined" && module.exports) {
    module.exports = { stripClckId, hasClckId, extractSbaTarget, isClckHost, unwrapHrefLi, isClckUrl };
}
