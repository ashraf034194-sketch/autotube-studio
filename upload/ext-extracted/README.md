# Flow Reverse Image Downloader

Yeh Chrome extension Google Labs Flow project ke generated-image cards ko **neeche se upar** scan karti hai. User jitne names ya numbers likhta hai, extension utni available images download karti hai aur har file ka saved naam wahi rakhti hai. Misal: `1,2,3` se `1.png`, `2.png`, `3.png`; custom names aur duplicate names bhi allowed hain.

## Install

1. Is folder ko unzip karke rakhein.
2. Chrome mein `chrome://extensions` kholen.
3. **Developer mode** enable karein.
4. **Load unpacked** select karke woh folder choose karein jisme `manifest.json` hai.
5. Google Flow project kholen aur images load hone dein.
6. Extension icon kholen, names/numbers enter karein, misal `1,2,3` ya `scene-a,scene-b,scene-c`.
7. **Exact folder choose karein** button dabakar apna actual destination folder select karein, jaise `D:\FlowBatch\Others\New Folder1`.
8. **Scan aur exact folder mein save karein** dabayein.

## Exact folder behavior

Is build mein Chrome Downloads API aur default Downloads path use nahi hota. Folder address type karne ke bajaye native folder picker se jo folder select kiya jata hai, extension `File System Access API` ke zariye files usi folder mein direct write karti hai. Protected URL ko popup ya background `fetch()` se download nahi kiya jata. Extension Flow ke apne rendered, authenticated image card ko visible-tab capture ke zariye PNG bytes mein convert karti hai, phir wahi bytes selected folder mein write karti hai. Is se `Failed to fetch` wala CORS/session route use hi nahi hota. Pehli dafa Chrome write permission mangega; **Allow** karein. Popup band hone se pehle saving complete hone dein.

## Naming behavior

Names comma, semicolon, ya new line se alag karein. Misal `1,2,3,4` ya `scene-a,scene-b,scene-c`. Duplicate names allowed hain; same name dobara aaye to extension usi filename ko overwrite kar sakti hai. **Names aur images ki exact count barabar hona zaroori nahi:** extra names ke liye image na ho to woh ignore hote hain, aur agar names kam hon to sirf utni images save hoti hain.

Images lower row pehle, aur same row mein right-to-left order mein apply hoti hain. Flow cards ko `data-tile-id` se track kiya jata hai, is liye thumbnails/redirect URLs badalne par bhi aik card ko duplicate count nahi kiya jata.

## Corrected build ko activate karna

Agar purani popup mein `Folder path`, `Filename prefix`, ya `Image numbers` field dikh rahi ho, to woh purani build hai. Chrome Extensions page par purani extension **Remove** karein, is v3.0 ZIP ko unzip karein, aur naya folder **Load unpacked** se load karein. Nayi popup mein **Exact folder choose karein** button zaroor hoga.

## Connection ya capture error ka hal

Agar `Receiving end does not exist` ya `Flow tab se connection nahi bana` aaye, extension ko `chrome://extensions` par **Reload** karein aur Flow project par `Ctrl+R` dabakar page reload karein. Agar `Flow image capture nahi ho saki` aaye to extension ko Remove karke v3.0 fresh folder se Load unpacked karein; purani v2 build use na karein.

## Important limitation

Flow image abhi generate/load na hui ho to pehle project ko fully load hone dein. Extension browser permission ke baghair kisi folder mein nahi likh sakti; isi liye destination folder picker se explicit permission li jati hai.
