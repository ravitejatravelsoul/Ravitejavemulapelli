import "server-only";
export interface SourceInterface { path: string; excerpts: string[] }
/** Exact bounded source fragments, not an inferred API specification. Vendor,
 * generated-output and secret files are never reference sources. */
export function sourceInterfaceExcerpts(files: Array<{path:string;content:string}>): SourceInterface[] {
  const source=files.filter(f=>/\.(?:html|[cm]?js|tsx?)$/i.test(f.path)&&!/(?:^|\/)(?:node_modules|\.git|\.next|dist|build)(?:\/|$)/.test(f.path));
  const result=new Map<string,string[]>();let apiLeft=1200,uiLeft=800;
  const add=(path:string,text:string,kind:"api"|"ui")=>{
    const excerpt=text.trim().slice(0,160),cost=excerpt.length+path.length+4;
    const left=kind==="api"?apiLeft:uiLeft;
    if(!excerpt||cost>left||result.get(path)?.includes(excerpt))return;
    if(kind==="api")apiLeft-=cost;else uiLeft-=cost;
    result.set(path,[...(result.get(path)??[]),excerpt]);
  };
  // Include setup/body-field facts from route-bearing source before the route
  // list; this is the same source data already authorized for QA, never env values.
  for(const file of source){
    if(!/\b(?:app|router)\.(?:get|post|put|patch|delete)\s*\(/.test(file.content))continue;
    let hints=0;
    for(const line of file.content.split(/\r?\n/)){
      const match=/req\.body|req\.headers|hashSync|bcrypt\.hash|INSERT.{0,30}users/i.exec(line);
      if(match&&hints++<4)add(file.path,line.slice(Math.max(0,match.index-45),match.index+90),"api");
    }
  }
  for(const file of source)for(const match of file.content.matchAll(/\b(?:app|router)\.(?:get|post|put|patch|delete)\s*\(\s*(["'])(\/[^"'\r\n]*)\1/g))add(file.path,match[0],"api");
  for(const file of source)for(const match of file.content.matchAll(/<(?:input|select|textarea|button|option|form)\b[^>]{0,500}>/gi)){
    let fragment=match[0];
    if(/^<(?:button|option)\b/i.test(fragment)){
      const label=file.content.slice((match.index??0)+match[0].length).match(/^([^<\r\n]{0,70})<\/(?:button|option)>/i);
      if(label)fragment+=label[0];
    }
    add(file.path,fragment,"ui");
  }
  return [...result].map(([path,excerpts])=>({path,excerpts}));
}
