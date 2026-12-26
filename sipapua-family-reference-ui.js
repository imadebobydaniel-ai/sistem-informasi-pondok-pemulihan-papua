(function () {
    "use strict";

    const states = new WeakMap();

    function attach(input, purpose) {
        if (!input || states.has(input)) return;

        const state = {
            timer: null,
            version: 0
        };

        states.set(input, state);

        const box = document.createElement("div");
        box.className = "family-reference-ui";
        box.setAttribute("aria-live", "polite");
        box.style.cssText =
            "margin-top:6px;position:relative;width:100%";

        input.insertAdjacentElement("afterend", box);

        function clear() {
            box.replaceChildren();
        }

        function message(value) {
            clear();
            const label = document.createElement("small");
            label.textContent = value;
            box.append(label);
        }

        function card(row, selectable) {
            const item = document.createElement(
                selectable ? "button" : "div"
            );

            if (selectable) item.type = "button";

            item.style.cssText =
                "display:flex;align-items:center;gap:10px;" +
                "width:100%;padding:8px;margin-bottom:5px;" +
                "text-align:left;background:#fff;color:#222;" +
                "border:1px solid #ddd;border-radius:8px";

            const image = document.createElement("img");
            image.src = row.photo;
            image.alt = "Foto " + row.nama;
            image.referrerPolicy = "no-referrer";
            image.style.cssText =
                "width:58px;height:68px;object-fit:contain;" +
                "flex-shrink:0;border-radius:5px";

            const info = document.createElement("div");
            info.style.cssText =
                "min-width:0;overflow-wrap:anywhere;font-size:12px";

            [
                row.nama,
                "NIJ: " + row.nij,
                "Wilayah Ibadah: " + row.wilayah,
                "\u2713 Anggota terdaftar"
            ].forEach((value, index) => {
                const line = document.createElement(
                    index === 0 ? "strong" : "div"
                );
                line.textContent = value;
                if (index === 3) line.style.color = "#198754";
                info.append(line);
            });

            item.append(image, info);

            if (selectable) {
                item.addEventListener("click", () => {
                    clearTimeout(state.timer);
                    state.version++;

                    input.value = row.nama;

                    input.dispatchEvent(new Event("input", {
                        bubbles: true
                    }));

                    clearTimeout(state.timer);
                    state.version++;

                    clear();
                    box.append(card(row, false));
                });
            }

            return item;
        }

        input.addEventListener("input", () => {
            clearTimeout(state.timer);
            const version = ++state.version;
            const query = input.value.trim();

            clear();

            if (query.length < 2) return;

            state.timer = setTimeout(async () => {
                const current = () =>
                    input.isConnected &&
                    box.isConnected &&
                    state.version === version &&
                    input.value.trim() === query;

                if (!current()) return;

                try {
                    const rows =
                        await window.SIPAPUA_FAMILY_DIRECTORY
                            .search(query, purpose, current);

                    if (!current()) return;

                    clear();

                    if (!rows.length) {
                        message("Tidak ada referensi. Lanjutkan pengisian manual.");
                        return;
                    }

                    rows.forEach(row =>
                        box.append(card(row, true))
                    );

                } catch {
                    if (current()) {
                        message("Referensi belum tersedia. Pengisian manual tetap dapat digunakan.");
                    }
                }
            }, 350);
        });
    }

    function init() {
        const spouse = document.getElementById("nama_pasangan");
        const children = document.getElementById("child_fields_container");

        attach(spouse, "pasangan");

        if (children) {
            const scan = () => {
                children.querySelectorAll(".nama-anak-input")
                    .forEach(input => attach(input, "anak"));
            };

            scan();

            new MutationObserver(scan).observe(children, {
                childList: true,
                subtree: true
            });
        }

        const marital = document.getElementById("status_pernikahan");

        if (marital && spouse) {
            marital.addEventListener("change", () => {
                spouse.dispatchEvent(new Event("input", {
                    bubbles: true
                }));
            });
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();