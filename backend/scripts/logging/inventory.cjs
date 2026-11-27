'use strict';
// Read-only syntactic inventory. Uses the project's TypeScript compiler (no application imports).
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const levels = new Set(['log','info','error','warn','debug','verbose','trace','fatal','event','withOperation']);
const loggerName = /logger|^log$|^application$/i;
function files(dir) {
  return fs.readdirSync(dir, {withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'en')).flatMap(e => {
    const p=path.join(dir,e.name);
    if(e.isDirectory()) return /^(node_modules|dist|__tests__|fixtures|__mocks__)$/.test(e.name)?[]:files(p);
    return e.isFile() && /\.tsx?$/.test(e.name) && !/\.(spec|test|d)\.tsx?$/.test(e.name) ? [p]:[];
  });
}
function literal(n) { return n && ts.isStringLiteralLike(n) ? n.text : null; }
function fields(n) {
  if(!n) return {keys:[], dynamic:false};
  if(!ts.isObjectLiteralExpression(n)) return {keys:[],dynamic:true};
  const keys=[]; let dynamic=false;
  for(const p of n.properties) {
    if(!p.name || ts.isComputedPropertyName(p.name)) dynamic=true;
    else if(ts.isIdentifier(p.name)||ts.isStringLiteralLike(p.name)) keys.push(p.name.text);
    else dynamic=true;
  }
  return {keys:[...new Set(keys)].sort(),dynamic};
}
function inventory(root) {
  const paths=files(root), rows=[];
  for(const file of paths) {
    const rel=path.relative(root,file).split(path.sep).join('/');
    const sf=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
    const aliases=new Map([['createLogger','factory.custom'],['LoggerService','factory.custom'],['Logger','factory.nest'],['ConsoleLogger','factory.nest'],['createBaileysLogger','factory.native'],['createSilentLogger','factory.native']]);
    for(const s of sf.statements) if(ts.isImportDeclaration(s) && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)) for(const e of s.importClause.namedBindings.elements) {
      const original=(e.propertyName||e.name).text; if(aliases.has(original)) aliases.set(e.name.text,aliases.get(original));
    }
    const receivers=new Set();
    function discover(n) {
      if((ts.isVariableDeclaration(n)||ts.isPropertyDeclaration(n)||ts.isParameter(n)) && n.name && ts.isIdentifier(n.name)) {
        const init=n.initializer; const type=n.type?.getText(sf)||'';
        if((init && (ts.isCallExpression(init)||ts.isNewExpression(init)) && aliases.has(init.expression.getText(sf))) || /\b(LoggerService|Logger|BaileysLogger|ConsoleLogger)\b/.test(type)) receivers.add(n.name.text);
      }
      ts.forEachChild(n,discover);
    }
    discover(sf);
    function visit(n) {
      if(ts.isCallExpression(n)||ts.isNewExpression(n)) {
        const target=n.expression.getText(sf), args=n.arguments||[];
        let kind=aliases.get(target), method=null, receiver=null;
        if(target==='emergencyLog') kind='output.emergency';
        if(ts.isPropertyAccessExpression(n.expression)) {
          method=n.expression.name.text; receiver=n.expression.expression.getText(sf);
          const tail=receiver.split('.').at(-1);
          if(receiver==='console') kind='output.console';
          else if(/^process\.(stdout|stderr)$/.test(receiver)&&method==='write') kind='output.stdio';
          else if(receiver==='applicationLogWriter' && method==='write') kind='output.writer';
          else if(levels.has(method)&&(loggerName.test(tail)||receivers.has(tail))) kind='call.logger_candidate';
          else if(method==='event' && /^LogLevel\./.test(args[0]?.getText(sf)||'')) kind='call.logger_candidate';
          else if(/^Logger(Service)?$/.test(receiver)&&levels.has(method)) kind='call.logger_candidate';
        }
        if(kind) {
          const row={file:rel,line:sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1,kind,target};
          if(method) row.method=method;
          if(kind==='call.logger_candidate' && method==='event') Object.assign(row,{level:args[0]?.getText(sf)||null,eventType:literal(args[1]),operation:literal(args[2]),metadata:fields(args[4])});
          if(kind==='call.logger_candidate' && method==='withOperation') Object.assign(row,{operation:literal(args[0]),metadata:fields(args[2])});
          rows.push(row);
        }
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
  }
  const counts={},methods={},subsystems={};
  for(const r of rows) { counts[r.kind]=(counts[r.kind]||0)+1; if(r.kind==='call.logger_candidate') {methods[r.method]=(methods[r.method]||0)+1;const area=r.file.split('/').slice(0,2).join('/');subsystems[area]=(subsystems[area]||0)+1;} }
  const events=rows.filter(r=>r.kind==='call.logger_candidate'&&r.method==='event');
  return {scope:'Production TypeScript syntactic candidates; not type-resolved or runtime coverage',sourceFiles:paths.length,counts,methods,subsystems,structured:{calls:events.length,distinctLiteralEvents:new Set(events.map(r=>r.eventType).filter(Boolean)).size,dynamicEvents:events.filter(r=>!r.eventType).length},rows};
}
if(require.main===module) {
  const root=path.resolve(process.argv[2]||'src');
  process.stdout.write(JSON.stringify(inventory(root),null,2)+'\n');
}
module.exports={inventory};
