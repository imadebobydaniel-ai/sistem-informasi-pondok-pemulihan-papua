(function (root) {
    "use strict";

    const prefix = "SIPAPUA-CARD ";
    const legacyPrefix = "sipapua://scan?t=";
    const pattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
    const storageKey = "sipapua_pending_card_scan";
    const validToken = token => typeof token === "string" && token.length === 43 && pattern.test(token);
    const paused = () => !root.SIPAPUA_MAINTENANCE || root.SIPAPUA_MAINTENANCE.isPaused("memberCard");
    const message = () => root.SIPAPUA_MAINTENANCE?.message("memberCard") ||
        "Kartu QR jemaat sedang dalam pemeliharaan.";

    function takeScan() {
        const token = root.sessionStorage.getItem(storageKey);
        root.sessionStorage.removeItem(storageKey);
        return validToken(token) ? token : null;
    }

    function scanDestination(decodedText) {
        takeScan();
        const token = decodedText.startsWith(prefix) ? decodedText.slice(prefix.length)
            : decodedText.startsWith(legacyPrefix) ? decodedText.slice(legacyPrefix.length) : null;
        if (validToken(token)) {
            root.sessionStorage.setItem(storageKey, token);
            return "bio-singkat-jemaat.html";
        }
        return decodedText.includes("@") ? "bio-singkat-jemaat.html?legacy=1" : null;
    }

    function restoredUser(auth) {
        if (auth.currentUser) return Promise.resolve(auth.currentUser);
        return new Promise((resolve, reject) => {
            const unsubscribe = auth.onAuthStateChanged(user => {
                queueMicrotask(() => unsubscribe());
                resolve(user);
            }, reject);
        });
    }

    async function call(name, data) {
        if (paused()) throw new Error(message());
        const firebase = root.firebase;
        const auth = firebase.auth();
        const user = await restoredUser(auth);
        if (!user || user.isAnonymous) throw new Error("Silakan masuk dengan akun SIPAPUA.");
                if (!root.SIPAPUA_QR_HTTP ||
            !root.SIPAPUA_QR_LIMITED_APP_CHECK) {
            throw new Error("Layanan QR sedang dimuat.");
        }
        return root.SIPAPUA_QR_HTTP.call(
            name, data, firebase, auth, user, paused, message
        );
    }

    function render(box, card, size) {
        box.textContent = "";
        if (!validToken(card?.token) || !Number.isFinite(card.expiresAt)) {
            throw new Error("QR kartu tidak valid.");
        }
        if (card.expiresAt <= Date.now()) throw new Error("QR kartu kedaluwarsa.");
        if (typeof root.QRCode !== "function" || !root.QRCode.CorrectLevel) {
            throw new Error("Pustaka QR tidak dapat dimuat. Muat ulang halaman.");
        }
        const image = box.ownerDocument.createElement("div");
        new root.QRCode(image, {
            text: prefix + card.token,
            width: size,
            height: size,
            colorDark: "#003366",
            colorLight: "#ffffff",
            correctLevel: root.QRCode.CorrectLevel.M
        });
        // QRCode.js sets the container title to the encoded payload.
        image.removeAttribute("title");
        if (!image.firstChild) throw new Error("Gambar QR kartu tidak dapat dibuat.");
        if (card.expiresAt <= Date.now()) throw new Error("QR kartu kedaluwarsa.");
        box.appendChild(image);
        root.setTimeout(() => {
            if (box.firstChild === image) box.textContent = "QR kedaluwarsa. Buka kembali kartu digital.";
        }, card.expiresAt - Date.now());
    }

    root.SIPAPUA_MEMBER_CARD = Object.freeze({ paused, message, takeScan, scanDestination, restoredUser, call, render });
})(window);
