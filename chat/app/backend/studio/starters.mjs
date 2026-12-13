// These examples are ordinary editable programs in the same language as a
// blank design. Pass just one to the small model to avoid mixing examples.
const scores = `title("Match day");
s.a ??= 0; s.b ??= 0; s.history ??= [];
grid(2,()=>{
  metric(s.a,"Ocean"); metric(s.b,"Rose");
  button("Ocean +",()=>{s.history.push([s.a,s.b]);s.a++},"#0066cc");
  button("Rose +",()=>{s.history.push([s.a,s.b]);s.b++},"#c12a52");
});
button("Undo",()=>{if(s.history.length)[s.a,s.b]=s.history.pop()});`;

const color = `title("Studio ink");
const r=slider("r","Red",0,255,218);
const g=slider("g","Green",0,255,72);
const b=slider("b","Blue",0,255,134);
const ink=\`rgb(\${r},\${g},\${b})\`;
html(\`<div style="height:120px;border-radius:20px;background:\${ink}"></div>\`);
text(ink);`;

const tiles = `title("Color garden");
s.cells ??= Array(16).fill(0);
const palette=["#dee7f5","#ed522c","#a94bcc","#246aff"];
grid(4,()=>{
  for(let i=0;i<16;i++){
    button(" ",()=>{s.cells[i]=(s.cells[i]+1)%palette.length},palette[s.cells[i]]);
  }
});`;

const shapes = `title("Orbit");
const distance=slider("distance","Distance",20,120,84);
const radius=slider("radius","Size",3,18,12);
html(\`<svg viewBox="0 0 300 160" style="background:#121332;border-radius:18px">
<circle cx="150" cy="80" r="18" fill="#ffba43"/>
<circle cx="\${150+distance}" cy="80" r="\${radius}" fill="#61caff"/>
</svg>\`);`;

const marks = `title("Three in a row");
const size=3;
s.cells ??= Array(size*size).fill("");
s.turn ??= 0;
const symbols=["X","O"];
const result=lineResult(s.cells);
grid(size,()=>{
  for(let i=0;i<s.cells.length;i++){
    button(s.cells[i]||" ",()=>{if(!result&&!s.cells[i])s.cells[i]=symbols[s.turn++%2]},"#126ae2");
  }
});
text(result||symbols[s.turn%2]+" to play");`;

const quantity = `title("Scale a recipe");
const guests=slider("guests","Guests",1,12,4);
metric(guests*80,"Grams of rice");
s.extra ??= false;
button(s.extra?"No extra portion":"Add one portion",()=>{s.extra=!s.extra});
text("Total: "+((guests+(s.extra?1:0))*80)+" g");`;

export function starter(prompt) {
  if (/from scratch|no templates?|without (?:a )?templates?/i.test(prompt)) {
    return '';
  }
  if (/tic[ -]?tac[ -]?toe|noughts and crosses/i.test(prompt)) {
    return marks;
  }
  if (/\b(?:scores?|scoreboard|teams?|points?|tally|counters?)\b/i.test(prompt)) {
    return scores;
  }
  if (/\b(?:pixels?|grid|tiles?|draw(?:ing)? pad|squares?|dots?)\b/i.test(prompt)) {
    return tiles;
  }
  if (/\b(?:colou?rs?|rgb|swatch|palette|hue|blend)\b/i.test(prompt)) {
    return color;
  }
  if (/\b(?:svg|space|planets?|sun|shapes?|circles?|radius|visualization|orbits?|graphic|drawing|visual|illustration|diagram)\b/i.test(prompt)) {
    return shapes;
  }
  return /\b(?:recipe|guest|serving|portions?|food|kitchen)\b/i.test(prompt) ? quantity : '';
}
