/**
 * The look of the report article page when the article carries its features (headline figures,
 * key-finding call-outs and the share image). Same palette and type as the rest of the site
 * (brand.ts, apps/site/mock/design-v1). No scripts, no outside fonts or images.
 */
export const ARTICLE_STYLE = `
.rp-hero{background:var(--violet);color:#FFFFFF}
.rp-hero .x{max-width:1240px;margin:0 auto;padding:56px 24px;display:flex;flex-wrap:wrap;gap:40px;align-items:center}
.rp-hero .t{flex:1 1 440px;display:flex;flex-direction:column;gap:20px;min-width:0}
.rp-hero .eyebrow{color:var(--lilac);margin:0}
.rp-hero h1{color:#FFFFFF;font-size:clamp(34px,6vw,56px);line-height:1.06}
.rp-hero .sub{margin:0;font-size:19px;line-height:1.55;color:var(--violet-text);max-width:560px}
.rp-actions{display:flex;flex-wrap:wrap;gap:12px}
.rp-actions .btn{background:#FFFFFF;color:var(--ink);border-color:#FFFFFF}
.rp-actions .btn:hover{background:var(--mist);color:var(--ink);border-color:var(--mist)}
.rp-actions .btn.ghost{background:transparent;color:#FFFFFF;border-color:#FFFFFF}
.rp-actions .btn.ghost:hover{background:var(--violet-dark);color:#FFFFFF}
.rp-shot{flex:1 1 420px;margin:0;min-width:0}
.rp-shot img{display:block;width:100%;height:auto;border:2px solid var(--ink);border-radius:6px;box-shadow:0 18px 40px rgba(17,16,20,.35);background:#FFFFFF}
.rp-figs{background:var(--ink);color:#FFFFFF}
.rp-figs ul{max-width:1240px;margin:0 auto;padding:48px 24px;list-style:none;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:32px}
.rp-figs li{margin:0;display:flex;flex-direction:column;gap:8px;min-width:0;border-top:2px solid var(--violet);padding-top:16px}
.rp-figs .big{font-size:clamp(56px,9vw,88px);line-height:1;font-weight:800;letter-spacing:-.04em;color:#FFFFFF}
.rp-figs .big small{font-size:clamp(24px,3.5vw,36px);color:var(--lilac);letter-spacing:0;margin-left:6px}
.rp-figs .lbl{font-size:18px;line-height:1.45;color:var(--silver)}
.rp-found{background:var(--mist)}
.rp-found .x{max-width:1240px;margin:0 auto;padding:56px 24px;display:flex;flex-direction:column;gap:24px}
.rp-found h2{color:var(--mist-ink);font-size:clamp(28px,5vw,40px)}
.rp-found .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:16px}
.rp-call{margin:0;background:#FFFFFF;border:1px solid var(--ink);border-top:8px solid var(--violet);padding:24px 28px 28px;display:flex;flex-direction:column;gap:14px;min-width:0}
.rp-call:nth-child(2){border-top-color:var(--cobalt)}
.rp-call:nth-child(3){border-top-color:var(--seafoam-text)}
.rp-call .mono-label{font-family:var(--mono);font-size:13px;color:var(--muted);margin:0}
.rp-call blockquote{margin:0;padding:0;border:0;background:none;font-size:clamp(20px,2.4vw,24px);line-height:1.4;font-weight:700;color:var(--ink)}
.rp-call blockquote::before{content:"\\201C";display:block;font-size:56px;line-height:.8;color:var(--violet);margin-bottom:6px}
.rp-call:nth-child(2) blockquote::before{color:var(--cobalt)}
.rp-call:nth-child(3) blockquote::before{color:var(--seafoam-text)}
.rp-call blockquote p{margin:0}
.rp-body{max-width:1240px;margin:0 auto;padding:56px 24px 24px;display:grid;grid-template-columns:230px minmax(0,1fr);gap:0 56px;align-items:start}
.rp-toc{position:sticky;top:16px;align-self:start;border:1px solid var(--ink);border-top:8px solid var(--violet);background:var(--mist);padding:16px 18px 12px}
.rp-toc-h{font-family:var(--mono);font-size:13px;color:var(--mist-label);margin:0 0 6px}
.rp-toc ol,.rp-toc-m ol{list-style:none;margin:0;padding:0;counter-reset:toc}
.rp-toc li,.rp-toc-m li{margin:0;counter-increment:toc}
.rp-toc a,.rp-toc-m a{display:flex;align-items:center;gap:10px;min-height:44px;color:var(--mist-ink);font-size:16px;line-height:1.3;font-weight:600;text-decoration:none}
.rp-toc a::before,.rp-toc-m a::before{content:counter(toc);flex:none;width:24px;height:24px;border-radius:50%;background:var(--violet);color:#FFFFFF;font-size:13px;line-height:24px;text-align:center}
.rp-toc a:hover,.rp-toc-m a:hover{text-decoration:underline;color:var(--violet-dark)}
.rp-toc-m{display:none}
.rp-toc-m details{margin:0;border:0;border-radius:0;padding:0}
.rp-body article{min-width:0;max-width:820px;counter-reset:sec;overflow-wrap:anywhere}
.rp-body article > h2{counter-increment:sec;margin-top:64px;margin-bottom:16px;padding:20px 0 0;border-top:8px solid var(--violet);font-size:clamp(28px,4vw,38px);scroll-margin-top:16px;display:flex;gap:14px;align-items:baseline}
.rp-body article > h2::before{content:counter(sec);flex:none;font-family:var(--mono);font-size:.5em;font-weight:700;color:#FFFFFF;background:var(--ink);padding:3px 10px;border-radius:4px;transform:translateY(-.15em)}
.rp-body article > h2:first-child{margin-top:0}
.rp-body article > h3{margin-top:36px;margin-bottom:10px;padding:8px 14px;background:var(--mist);border-left:6px solid var(--violet);color:var(--mist-ink);scroll-margin-top:16px}
.rp-body article > p,.rp-body article > ul,.rp-body article > ol{max-width:70ch}
.rp-body article > ul,.rp-body article > ol{background:#FFFFFF;border:1px solid var(--line);border-left:6px solid var(--cobalt);padding:14px 20px 14px 40px;margin:16px 0}
.rp-body article > blockquote{max-width:70ch}
.rp-srv{--c:var(--violet);position:relative;margin:16px 0;padding:18px 22px 6px 68px;background:#FFFFFF;border:1px solid var(--ink);border-left:8px solid var(--c);max-width:70ch}
.rp-srv[data-verdict=repeats],.rp-body tr[data-verdict=repeats]{--c:var(--red)}
.rp-srv[data-verdict=safe],.rp-body tr[data-verdict=safe]{--c:var(--seafoam-text)}
.rp-srv[data-verdict=unclear],.rp-body tr[data-verdict=unclear]{--c:var(--cobalt)}
.rp-srv[data-verdict=untested],.rp-body tr[data-verdict=untested]{--c:var(--na)}
.rp-srv::before,.rp-body tr[data-verdict] td:nth-child(2)::before{content:"\\00D7";position:absolute;left:18px;top:16px;width:34px;height:34px;border-radius:50%;background:var(--c);color:#FFFFFF;font-size:22px;font-weight:800;line-height:34px;text-align:center}
.rp-srv[data-verdict=safe]::before,.rp-body tr[data-verdict=safe] td:nth-child(2)::before{content:"\\2713"}
.rp-srv[data-verdict=unclear]::before,.rp-body tr[data-verdict=unclear] td:nth-child(2)::before{content:"?"}
.rp-srv[data-verdict=untested]::before,.rp-body tr[data-verdict=untested] td:nth-child(2)::before{content:"\\2013"}
.rp-srv p{margin:0 0 12px}
.rp-srv-link{color:var(--ink);text-decoration-thickness:2px;text-underline-offset:3px}
.rp-srv-link:hover{color:var(--violet-dark)}
.rp-body tr[data-verdict] td:nth-child(2){position:relative;padding-left:48px}
.rp-body tr[data-verdict] td:nth-child(2)::before{left:10px;top:8px;width:28px;height:28px;font-size:18px;line-height:28px}
.rp-end{background:var(--ink);color:#FFFFFF}
.rp-end .x{max-width:1240px;margin:0 auto;padding:48px 24px;display:flex;flex-wrap:wrap;gap:20px 40px;align-items:center;justify-content:space-between}
.rp-end h2{color:#FFFFFF;font-size:clamp(26px,4vw,36px)}
.rp-end p{margin:6px 0 0;color:var(--silver);max-width:560px}
.rp-end .btn{background:#FFFFFF;color:var(--ink);border-color:#FFFFFF}
.rp-end .btn:hover{background:var(--mist);color:var(--ink)}
@media (max-width:900px){
.rp-body{display:block}
.rp-toc{display:none}
.rp-toc-m{display:block;position:sticky;top:0;z-index:5;background:var(--mist);border-bottom:2px solid var(--violet)}
.rp-toc-m summary{display:flex;align-items:center;min-height:44px;padding:0 16px;font-weight:800;color:var(--mist-ink);cursor:pointer}
.rp-toc-m ol{max-height:60vh;overflow-y:auto;padding:0 16px 8px}
}
@media (max-width:560px){
.rp-hero .x{padding:36px 16px;gap:28px}
.rp-figs ul{padding:36px 16px;gap:24px}
.rp-found .x{padding:40px 16px}
.rp-call{padding:20px 18px 22px}
.rp-body{padding:20px 16px 16px}
.rp-toc-m{margin:0 -16px 20px}
.rp-body article > h2{margin-top:44px;flex-wrap:wrap}
.rp-srv{padding:16px 16px 4px 16px}
.rp-srv::before{position:static;display:block;margin-bottom:10px}
.rp-end .x{padding:36px 16px}
}
`;
