// ==UserScript==
// @name         OptionStrat Unlock
// @namespace    http://tampermonkey.net/
// @version      12.0
// @match        https://optionstrat.com/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const TARGET_LEVEL = 2;

    // =========================================================================
    // FETCH INTERCEPT
    // Scoped to /api/user only. patchUserPayload handles both flat user objects
    // and nested { user: {...} } shapes explicitly, no clever fallback logic.
    // =========================================================================

    const _fetch = window.fetch;
    window.fetch = async function (...args) {
        const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url ?? '');
        const response = await _fetch.apply(this, args);
        if (!/\/api\/user\b/.test(url)) return response;
        try {
            const json = await response.clone().json();
            // Handle both { accessLevel } and { user: { accessLevel } } shapes
            const user = (json?.user && typeof json.user.accessLevel === 'number') ? json.user
                       : (typeof json?.accessLevel === 'number')                   ? json
                       : null;
            if (!user) return response;
            user.accessLevel = TARGET_LEVEL;
            user.liveData = true;
            return new Response(JSON.stringify(json), {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            });
        } catch (_) {
            return response;
        }
    };

    // =========================================================================
    // FIBER HELPERS
    // No Set: we only traverse child + sibling, which form a proper tree.
    // earlyExit flag lets callers stop the walk once they have what they need.
    // =========================================================================

    function walkFibers(fiber, cb) {
        if (!fiber) return;
        if (cb(fiber) === false) return; // cb returns false to stop branch
        walkFibers(fiber.child, cb);
        walkFibers(fiber.sibling, cb);
    }

    function getRootFiber() {
        // #__next is the canonical Next.js mount point. No need to check body.
        const anchor = document.getElementById('__next');
        if (anchor) {
            const key = Object.keys(anchor).find(k => k.startsWith('__reactFiber'));
            if (key) {
                let f = anchor[key];
                while (f.return) f = f.return;
                return f;
            }
        }
        // Fallback for non-standard setups
        for (const el of document.querySelectorAll('*')) {
            const key = Object.keys(el).find(k => k.startsWith('__reactFiber'));
            if (key) {
                let f = el[key];
                while (f.return) f = f.return;
                return f;
            }
        }
        return null;
    }

    // =========================================================================
    // USER OBJECT PATCHING
    // We proxy accessLevel and liveData so React cannot reset them on re-render.
    // uuid is set to a non-empty string so downstream uuid truthiness checks pass.
    // =========================================================================

    function proxyUser(user) {
        if (!user || user.__proxied) return;
        user.__proxied = true;
        for (const [prop, value] of [['accessLevel', TARGET_LEVEL], ['liveData', true]]) {
            try {
                Object.defineProperty(user, prop, {
                    get: () => value, set: () => {},
                    configurable: true, enumerable: true,
                });
            } catch (_) {
                user[prop] = value;
            }
        }
    }

    // Trap future .user assignments on the context value object so re-login
    // and token refresh are handled automatically.
    function trapUserAssignments(val) {
        if (val.__trapped) return;
        val.__trapped = true;
        let _user = val.user;
        Object.defineProperty(val, 'user', {
            get: () => _user,
            set: (u) => { _user = u; proxyUser(u); },
            configurable: true, enumerable: true,
        });
    }

    function patchUserContext(root) {
        walkFibers(root, fiber => {
            if (fiber.tag !== 10) return; // tag 10 = ContextProvider
            const val = fiber.memoizedProps?.value;
            if (!val || typeof val !== 'object' || !('login' in val) || !('logout' in val)) return;

            if (val.user) {
                proxyUser(val.user);
            } else {
                // Logged out: inject a fake user. uuid is intentionally non-empty
                // so any downstream `if (user.uuid)` auth checks pass.
                val.user = {
                    email: 'free@optionstrat.com',
                    uuid: '00000000-0000-0000-0000-000000000000',
                    accessLevel: TARGET_LEVEL,
                    liveData: true,
                    proStatus: 1,
                    masqueraded: false,
                    emailVerificationStatus: 2,
                };
                proxyUser(val.user);
            }

            trapUserAssignments(val);

            // Patch React's internal context store so in-flight useContext()
            // calls read the proxied value without waiting for a re-render.
            const ctx = fiber.type?._context ?? fiber.type;
            if (ctx && '_currentValue' in ctx) {
                proxyUser(ctx._currentValue?.user);
                proxyUser(ctx._currentValue2?.user);
            }
        });
    }

    // Dispatch a no-op on the nearest hook we can find on the context provider
    // itself, not just whatever fiber happens to come first in the walk.
    function scheduleRerender(root) {
        walkFibers(root, fiber => {
            if (fiber.tag !== 10) return;
            const val = fiber.memoizedProps?.value;
            if (!val || typeof val !== 'object' || !('login' in val) || !('logout' in val)) return;

            // Walk up from the provider to find its owner's stateful hook
            let f = fiber.return;
            while (f) {
                let hook = f.memoizedState;
                while (hook) {
                    if (typeof hook.queue?.dispatch === 'function') {
                        hook.queue.dispatch(s => s);
                        return false; // stop the walk, we're done
                    }
                    hook = hook.next;
                }
                f = f.return;
            }
        });
    }

    function run() {
        const root = getRootFiber();
        if (!root) return false;
        patchUserContext(root);
        scheduleRerender(root);
        return true;
    }

    // =========================================================================
    // INITIALIZATION
    // Burst poll for initial render, single MutationObserver for everything
    // after. readyState guard ensures DOMContentLoaded never gets missed.
    // =========================================================================

    function init() {
        let attempts = 0;
        const poll = setInterval(() => {
            if (run() || ++attempts > 20) clearInterval(poll);
        }, 100);

        let debounce;
        new MutationObserver(() => {
            clearTimeout(debounce);
            debounce = setTimeout(run, 400);
        }).observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();