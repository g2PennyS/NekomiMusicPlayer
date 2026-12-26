/* ============================================================
   sys-icons.js · 系统集成要用的图标（托盘 + 任务栏缩略图按钮）

   ⚠️ 这个文件是**生成**出来的，别手改 —— 改 tools/dev/make-icons.mjs
      然后 `node tools/dev/make-icons.mjs` 重新生成。

   为什么是 base64 而不是 assets/*.png：Tray / setThumbnailToolBar 只吃
   nativeImage，而这些图标要在**打包后的 asar 里**也读得到。base64 走
   nativeImage.createFromDataURL 完全不碰文件系统，也就没有「asar 路径读不到」
   这一类只在打包后才炸的问题（这种坑这个项目踩过好几次）。顺带一个好处：
   它是纯文本，static-check 能直接把它解开验尺寸和像素。

   尺寸（改这里的话 static-check 的断言要一起改）：
     tray       16×16  托盘图标（Windows 托盘常态就是 16）
     tray2x     32×32  同一个图案的 2 倍图，给高 DPI 屏 —— Tray 用
                       nativeImage.addRepresentation 挂在 16 那张上
     prev/play/pause/next  16×16  任务栏缩略图上的三颗控制键
   ============================================================ */

module.exports = {
  tray: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAsElEQVR42mNgQALaedkG2nnZDgSwAQM60M7LFtDOy96vnZf9n0gMUiuAbAApmuGGIDsbqyK3hrr/CZMm/LcoL8FliAED1F9YFUzdvvU/CHz69g3MxmKQA1EGwADMILIN2HDyBNhbJBtw6vYtcFhgUUOcAXhiArsBoMAC2bjowD7SDYBpQgZEGxDc2Y6hGeR/QgYYICccUFTBAMg1BFKjAUZShqU+tOjCnZSpkpkoyc4A80z2KKfyGYgAAAAASUVORK5CYII=",
  tray2x: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABI0lEQVR42mNgGKxAOy/bQDsvu0E7L3s/hRhkhgGpFoM0/qcy3k/QIdp52Q7aednvaWA5DIPMdsDnc1pajuwIA2wO2E8Hy+HRgc33/+mMDZAd0ECOIdVLFv+fun0rGCdMmkCq/gaKg//U7Vv/kQGIT4JD9lPdAcgOCe5sHzgHwMCGkyf+uzXUDZwDYGDRgX0D44BP376BE6hFeQn9HUAg+GnnAJAYAYtp4wASsyD1HUBRcTzqAGIcAMpKubNnwst+EJtuDuhYuwacp/EBmjkAlJ+JATRxACiYiQU0cQAxvgepAaUJSh2AtUECqkQIWU5Bi6iBYJMMlPKfvn2L1XIyfY29SYYvGkCOQG56gdg4ajfyG6WDolk+4B2TQdE1GxSdU3oDABGigycHRQdgAAAAAElFTkSuQmCC",
  prev: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAR0lEQVR42mNgGJng////AtgEE/7//7///////Xg0OkDVNGCTbPgPAfvxaIQB4gzAopE4A/BopJMBFHuB3ECkLBopTkhDFwAAGnISAjofatUAAAAASUVORK5CYII=",
  play: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAR0lEQVR42mNgGH7g////CiBMiQEO/yGg4f///wKUGAAC7////59AiQEwcB8kTokBMLD/////BgNiANleoCgQyY5GyhLS0AMA3BDFn+Aoi9oAAAAASUVORK5CYII=",
  pause: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAMUlEQVR42mNgGH7g////Cv///28AYSSxBihWIMYAh/9QgCQGAw6jBowYAyhLSEMPAABwqNut4MUIOgAAAABJRU5ErkJggg==",
  next: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAARklEQVR42mNgGD7g////ApQa0PD////9////d8Cjph+qJgGXATCA1SCoOAg0EDIAq0HkGIBi0IAYQLYXyA5EiqJRgGFkAgBUtxICvS2cXAAAAABJRU5ErkJggg==",
};
