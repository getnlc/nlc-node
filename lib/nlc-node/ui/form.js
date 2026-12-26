/* OpenSky's form: four shells of fine light turning inside each other round a small bright heart.
   One file, no dependencies. It draws and behaves; it never decides what happens next and never opens a microphone: the page that uses it does.

   const form = OpenSkyForm.create(host, { behind: 'bright', radius: 132, place: { right: 264, bottom: 258 } });
     host      a positioned element the form lives in. The NLC colour tokens (--ink --paper --panel --blue) are read from it.
     behind    'bright' or 'dark': what is behind the form right now. Change later with form.look({ behind }); call form.look() after a theme change.
     radius    size when closed and quiet, px; a raised voice swells it by up to about 30%.   place  centre, px from the host's right and bottom edges.   touch: false turns off touch.
   form.go(state)   listen · think · work · ask · yes · no · ebb (nobody answered) · done · leave
   form.hear(read, sampleRate, who)   read(Float32Array(2048)) fills in the newest samples, every frame. who: 'person' moves the shells, 'self' (OpenSky speaking) moves only the heart. form.hear(null) for quiet.
   form.progress    0 to 1 while working: each quarter draws one shell further round.
   form.setOpen(v)  opens the rings into a page round form.content, an element you fill with something to read. The page takes its size from the words; the sphere itself never holds text.
   form.gather()    takes what was being read into the heart and closes the page. Follow it with go('ask').
   usual: dB        how loudly this person normally speaks, so quiet and raised voices show. Measure it once at setup: OpenSkyForm.usual(samples, sampleRate). Change it with form.look({ usual }).
   form.ear         .loud .held .spoken .quiet, for the page to know when the person has finished.
   form.on(fn)      called with the state when it changes, 'gone' last. Nothing is drawn once it is gone. */
const OpenSkyForm = (() => {
'use strict';
const N = 4, TAU = Math.PI * 2;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x)), mix = (a, b, k) => a + (b - a) * k;
const ease = x => { x = clamp(x); return 1 - Math.pow(1 - x, 3); }, soft = x => { x = clamp(x); return x * x * (3 - 2 * x); };
const toward = (a, b, dt, tau) => a + (b - a) * (1 - Math.exp(-dt / tau));

/* ---------- rotation ---------- */
const qMul = (a, b) => [a[3]*b[0]+a[0]*b[3]+a[1]*b[2]-a[2]*b[1], a[3]*b[1]-a[0]*b[2]+a[1]*b[3]+a[2]*b[0], a[3]*b[2]+a[0]*b[1]-a[1]*b[0]+a[2]*b[3], a[3]*b[3]-a[0]*b[0]-a[1]*b[1]-a[2]*b[2]];
const qNorm = q => { const l = Math.hypot(...q) || 1; return q.map(v => v / l); };
const qAxis = (x, y, z, a) => { const l = Math.hypot(x, y, z) || 1, s = Math.sin(a / 2) / l; return [x*s, y*s, z*s, Math.cos(a / 2)]; };
const qSlerp = (a, b, k) => { let d = a[0]*b[0]+a[1]*b[1]+a[2]*b[2]+a[3]*b[3]; if (d < 0) { b = b.map(v => -v); d = -d; }
  if (d > .9995) return qNorm(a.map((v, i) => mix(v, b[i], k)));
  const t = Math.acos(d), s = Math.sin(t), p = Math.sin((1 - k) * t) / s, r = Math.sin(k * t) / s; return a.map((v, i) => v * p + b[i] * r); };
const qFromY = v => { const l = Math.hypot(...v), x = v[0] / l, y = v[1] / l, z = v[2] / l; return y < -.9999 ? [1, 0, 0, 0] : qNorm([z, 0, -x, 1 + y]); };
const qMat = (q, o, i) => { const [x, y, z, w] = q; o.set([1-2*(y*y+z*z), 2*(x*y+z*w), 2*(x*z-y*w), 2*(x*y-z*w), 1-2*(x*x+z*z), 2*(y*z+x*w), 2*(x*z+y*w), 2*(y*z-x*w), 1-2*(x*x+y*y)], i * 9); };

/* ---------- hearing: loudness, onsets, pitch, all from the newest samples ---------- */
class Ear {
  constructor() { this.buf = new Float32Array(2048); this.usual = -20; this.reset(); }
  reset() { this.floor = -62; this.peak = -30; this.loud = 0; this.level = 0; this.pitch = 0; this.mean = 0; this.tones = []; this.held = 0; this.clear = 0; this.spoken = 0; this.quiet = 0; this.raw = 0; this.hz = 0; this.body = 0; this.syl = [0, 0, 0]; this.top = [-34, -40, -44]; this.avg = [0, 0, 0]; }
  hear(b, sr, dt) {
    let e = 0; const n = Math.round(sr * .010), L = b.length;
    for (let i = L - n; i < L; i++) e += b[i] * b[i];
    const db = 10 * Math.log10(e / n + 1e-9);
    this.floor = clamp(db < this.floor ? toward(this.floor, db, dt, .15) : this.floor + dt * .8, -66, -40);
    this.peak = clamp(db > this.peak ? toward(this.peak, db, dt, .1) : this.peak - dt * .9, Math.max(-36, this.floor + 20), -6);
    const x = this.raw = clamp((db - Math.max(this.floor + 8, this.peak - 30)) / (this.peak + 1 - Math.max(this.floor + 8, this.peak - 30)));
    let hz = 0, c = 0; if (x > .12) [hz, c] = this.tone(b, sr);
    const voiced = c > .55 ? 1 : 0;
    /* a voice earns the full range over about a tenth of a second; a cough, clap or knock never does */
    this.held = clamp(this.held + (voiced ? dt / .12 : -dt / .30));
    const want = Math.min(Math.pow(x, 1.25), .30 + .70 * this.held);
    this.loud = toward(this.loud, want, dt, want > this.loud ? .032 : .26);
    /* how loud, against the way this person usually speaks: about .1 for a murmur, .5 for their normal voice, 1 for a raised one */
    const rel = db - this.usual, lv = x > .05 ? clamp(rel < 0 ? .5 * Math.pow(clamp(1 + rel / 26), 1.5) : .5 + rel / 22) * (.45 + .55 * this.held) : 0;
    this.level = toward(this.level, lv, dt, lv > this.level ? .07 : .50);
    if (voiced) { this.hz = hz; const s = 12 * Math.log2(hz / 110); this.tones.push(s); if (this.tones.length > 150) this.tones.shift(); this.mean = [...this.tones].sort((a, b) => a - b)[this.tones.length >> 1]; this.pitch = toward(this.pitch, clamp((s - this.mean) / 5, -1, 1), dt, .06); }
    else this.pitch = toward(this.pitch, 0, dt, .55);
    /* syllables: how strongly the low, middle and high parts of the voice speak right now. Vowels, open sounds and s-sounds light different shells. */
    const k1 = 1 - Math.exp(-TAU * 480 / sr), k2 = 1 - Math.exp(-TAU * 1900 / sr), m = Math.round(sr * .014); let l1 = 0, l2 = 0, l3 = 0, E = [0, 0, 0];
    for (let i = L - Math.min(L, m * 2); i < L; i++) { l1 += (b[i] - l1) * k1; l3 += (l1 - l3) * k1; l2 += (b[i] - l2) * k2; if (i >= L - m) { E[0] += l3 * l3; E[1] += (l2 - l1) ** 2; E[2] += (b[i] - l2) ** 2; } }
    const gate = soft(x * 5) * (.30 + .70 * this.held);
    for (let j = 0; j < 3; j++) { const d = 10 * Math.log10(E[j] / m + 1e-9); this.top[j] = clamp(d > this.top[j] ? toward(this.top[j], d, dt, .06) : this.top[j] - dt * 2, -52, -6); const z = clamp((d - this.top[j] + 24) / 24) * gate; this.avg[j] = toward(this.avg[j], z, dt, z > this.avg[j] ? .10 : .10); const y = clamp(Math.pow(z, 3) * .26 + Math.max(0, z - this.avg[j]) * 2.3); /* what is new in the voice, not that it goes on */ this.syl[j] = toward(this.syl[j], y, dt, y > this.syl[j] ? .016 : .06); }
    this.body = toward(this.body, this.loud, dt, this.loud > this.body ? .22 : .65);
    if (x > .2 && this.held > .3) { this.spoken += dt; this.quiet = 0; } else this.quiet += dt;
  }
  tone(b, sr) { /* normalised autocorrelation, 75 to 380 Hz, on a decimated 40 ms */
    const k = Math.max(1, Math.round(sr / 8000)), r = sr / k, n = Math.min(320, Math.floor(b.length / k)), a = this.a ||= new Float32Array(320), o = b.length - n * k;
    let m = 0; for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < k; j++) s += b[o + i * k + j]; m += a[i] = s / k; } m /= n; for (let i = 0; i < n; i++) a[i] -= m;
    const lo = Math.floor(r / 380), hi = Math.min(Math.ceil(r / 75), n >> 1), w = n - hi; let best = 0, bl = 0, e0 = 1e-9; const cs = [];
    for (let i = 0; i < w; i++) e0 += a[i] * a[i];
    for (let l = lo; l <= hi; l++) { let s = 0, e = 1e-9; for (let i = 0; i < w; i++) { s += a[i] * a[i + l]; e += a[i + l] * a[i + l]; } const c = cs[l] = s / Math.sqrt(e0 * e); if (c > best) { best = c; bl = l; } }
    for (let l = lo + 1; l < bl; l++) if (cs[l] > best * .9 && cs[l] >= cs[l - 1] && cs[l] >= cs[l + 1]) { bl = l; break; }
    return [bl ? r / bl : 0, best];
  }
}

/* the last second of voice, kept so it can travel along the shells; it spreads and softens as it ages */
const HN = 48, HSTEP = .021;
const SHAPE = `#version 300 es
precision highp float;
uniform mat3 uR[4]; uniform vec4 uA[4]; uniform vec4 uB[4]; uniform vec4 uH[${HN}];
uniform vec4 uTouch; uniform vec4 uV; uniform vec4 uP; uniform float uScat,uBr; uniform vec4 uX,uG; // uX: half the canvas px, how far a syllable parts the lines, its light; uG: the page, half width and height px, how open, time
 // uV: Rpx, half size px, dpr, voice amount
const float PI=3.14159265;
vec4 heard(float age){ float x=clamp(age/${HSTEP},0.,${HN - 1}.01-1.); int i=int(x); vec4 a=uH[max(i-1,0)],b=uH[i],c=uH[min(i+1,${HN - 1})],d=uH[min(i+2,${HN - 1})]; float f=x-float(i);
  return (a*(1.-f)*(1.-f)*(1.-f)+b*(3.*f*f*f-6.*f*f+4.)+c*(-3.*f*f*f+3.*f*f+3.*f+1.)+d*f*f*f)/6.; }
vec2 say(int s,float t){ float far=sqrt(t*t+.004), dl=float(3-s)*.040+.012; vec4 h=heard(far*.84-.045+dl)*uV.w; h.w=heard(sqrt(t*t+.05)*.42+dl).w*uV.w; // the heart first, then each shell outward
  float e=s==0?h.x*.75+h.y*.35:s==1?h.x*.35+h.y*.8:s==2?h.y*.65+h.z*.5:h.z*.8+h.y*.35; return vec2(min(e,1.1),h.w); }
float shut(float h){ return smoothstep(3.02,3.14,h); }
float taper(float t,float h){ return mix(pow(max(cos(t*PI*.5),0.),.9),1.,shut(h)); }
vec3 at(int s,float t,float v,float ph,float f){ // uA: radius, half length, spread, latitude; uB: weight, film, gleam place, gleam strength; f: which strand
  vec4 a=uA[s]; vec2 e=say(s,t); float hold=taper(t,a.y)*mix(max(cos(t*PI*.5),0.),1.,shut(a.y)), th=t*a.y+ph*uScat;
  float part=e.x*hold*(.085-.012*float(s))*uX.z*f; // five hair-fine strands lie as one line; a syllable opens them like a breath and runs along
  float la=a.w+v*a.z+e.y*.15*hold*(mod(float(s),2.)<.5?1.:-1.)+part/a.x, r=a.x+abs(part)*.18;
  vec3 p=uR[s]*(vec3(cos(la)*cos(th),sin(la),cos(la)*sin(th))*r);
  vec2 d=p.xy-uTouch.xy; float w=exp(-dot(d,d)*7.)*uTouch.z; p.xy+=d*w*.62; p.z-=w*.16; return p; }
float lens(float z){ return 4.4/(4.4-z); }
vec2 flat2(vec3 p){ return p.xy*lens(p.z)*uV.x; }
/* to be read, each ring lets go of the sphere and runs round the page instead, keeping its own direction from the middle, so nothing crosses on the way */
vec2 spot(int s,float t,float v,float ph,float f){ vec2 q=flat2(at(s,t,v,ph,f)); if(uG.z<.001) return q;
  float g=atan(q.y,q.x), m=float(s==3?2:s+1); vec2 d=vec2(cos(g),sin(g)), b=abs(d)/uG.xy; float r=pow(pow(b.x,3.2)+pow(b.y,3.2),-.3125);
  r+=2.+4.5*float(s)+v*5.+8.*sin(g*m+ph*2.+uG.w*(mod(float(s),2.)<.5?.32:-.26))+say(s,t).x*uX.z*13.*f; return mix(q,d*r,uG.z); }
`;
const LINE_V = SHAPE + `layout(location=0) in vec2 aT; layout(location=1) in vec4 aI; layout(location=2) in float aF; out float d; out vec4 k;
void main(){ int s=int(aI.x); float t=aT.x, h=uA[s].y; vec3 p=at(s,t,aI.y,aI.w,aF); vec2 a=spot(s,t-.003,aI.y,aI.w,aF),b=spot(s,t+.003,aI.y,aI.w,aF),q=spot(s,t,aI.y,aI.w,aF);
  vec2 g=b-a; g=length(g)>1e-4?normalize(g):vec2(1,0); float z=clamp(p.z/max(uA[0].x,.5),-1.,1.); float near=smoothstep(-1.,.9,z), tp=taper(t,h); if(uG.z>.001){ float g=atan(q.y,q.x); /* on the page a line is brightest by the heart and comes and goes along the rest of its way */ float w=.5+.5*sin(g-aI.w*1.7+uG.w*.22), top=exp(-dot(q-vec2(0,uG.y),q-vec2(0,uG.y))/(uG.x*uG.x*.5)); near=mix(near,.42+.50*w*w+.35*top,uG.z); z=mix(z,.4,uG.z); }
  float e=say(s,t).x, gd=abs(t-uB[s].z); gd=min(gd,2.-gd); float gleam=exp(-gd*gd*42.)*uB[s].w, hot=clamp(e*uX.w+gleam,0.,1.)*near*(1.-.5*abs(aF));
  float hw=mix(.34,.72,near)*mix(.4,1.,tp)*(.6+.4*aI.z)*uP.x*(1.+.9*hot), bl=mix(uP.y,.3,smoothstep(-.95,.05,z));
  float sec=mix(smoothstep(.02,.12,uA[s].z)*uTouch.w,1.,step(.95,aI.z)), strand=abs(aF)<.1?1.:(1.-.42*abs(aF))*.72*smoothstep(.02,.25,e*tp);
  float al=uB[s].x*aI.z*sec*tp*sqrt(tp)*mix(uP.z,1.,near*near)*hw/(hw+bl*.42)*strand*(.86+.5*hot)*mix(1.,(1.-.45*(1.-near)*min(e,1.))*(abs(aF)<.1?1.:.62)*(s>1?1.-.35*min(e*uX.w,1.):1.),uBr);
  if(uBr>.5&&uP.w<.5){ hw*=1.+.45*hot; bl=max(bl*.8,.45); } float w=hw+bl*1.6+1.2; if(uP.w>.5){ w=15.; hw=0.; al=uB[s].x*aI.z*sec*tp*mix(uBr*.10+(1.-uBr)*.35*near,near,near)*(mix(.05*uTouch.w+.02,.075,uBr)+mix(.17,.20,uBr)*hot)*(abs(aF)<.1?1.:.22*strand); }
  k=vec4(hw,bl,al,hot); d=aT.y*w; q+=vec2(-g.y,g.x)*aT.y*w; gl_Position=vec4(q/uX.xy,0,1); }`;
const LINE_F = `#version 300 es
precision highp float; in float d; in vec4 k; uniform vec4 uP,uV; uniform vec3 uBlue,uHot; uniform float uBright; out vec4 o;
void main(){ float x=abs(d), a; vec3 c;
  if(uP.w>.5){ a=(exp(-x*x/9.)*.55+exp(-x*x/42.)*.6)*(1.-smoothstep(10.,15.,x)); c=uBlue; }
  else { float px=.5/uV.z; a=1.-smoothstep(max(k.x-k.y*.5-px,0.),k.x+k.y*1.5+px,x);
    float inner=uBright>.5?1.-smoothstep(k.x*.55,k.x*1.15+px*1.3,x):1.; c=mix(uBlue,uHot,clamp(uBright>.5?k.w*1.5-.25:k.w*.9+.22,0.,1.)*inner); }
  a*=clamp(k.z,0.,1.); o=vec4(c*a,a*(uP.w>.5&&uBright<.5?.5:1.)); }`;
const FILM_V = SHAPE + `layout(location=0) in vec2 aG; uniform int uS; out vec3 k; out float v_;
void main(){ int s=uS; float t=aG.x,v=aG.y*2.-1.; vec3 p=at(s,t,v,0.,0.); vec3 n=normalize(p), e=normalize(vec3(-p.xy,4.4-p.z)); float f=pow(1.-abs(dot(n,e)),2.4), z=clamp(p.z,-1.,1.);
  k=vec3(f,pow(max(1.-t*t,0.),1.6),smoothstep(-1.1,1.,z)); v_=v; gl_Position=vec4(flat2(p)/uX.xy,0,1); }`;
const FILM_F = `#version 300 es
precision highp float; in vec3 k; in float v_; uniform vec4 uB1; uniform vec3 uBlue; out vec4 o;
void main(){ float a=(1.-v_*v_); a*=a*k.y*(.25+1.3*k.x)*mix(.4,1.,k.z)*uB1.y*uB1.x;
  a+=(fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5)/255.*step(.002,a); a=clamp(a,0.,1.); o=vec4(uBlue*a,a); }`;
const HAZE_V = `#version 300 es
layout(location=0) in vec2 aQ; out vec2 p; uniform vec4 uV,uX; void main(){ p=aQ*uX.xy/uV.x; gl_Position=vec4(aQ,0,1); }`;
const HAZE_F = `#version 300 es
precision highp float; in vec2 p; uniform vec4 uV,uM,uC,uO,uG; uniform vec3 uMist,uPaper,uBlue,uHot; uniform float uTurn; out vec4 o;
// uM: mist, sphere radius, veil, rim; uO: how open, band of light at the rim, heart place; uC: heart light, bloom px, core px, core light
vec4 over(vec4 o,vec3 c,float a,float n){ a=clamp(a+n*step(.004,a),0.,1.); return vec4(c*a,a)+o*(1.-a); }
void main(){ float r=length(p),q=r/uM.y; float n=(fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5)/255.; o=vec4(0);
  float deep=sqrt(max(1.-q*q,0.)); // as deep as the ball is there: a volume of light, with no drawn edge
  vec2 b=abs(p*uV.x)/max(uG.xy,vec2(1.)); float e=pow(pow(b.x,3.2)+pow(b.y,3.2),.3125), away=(e-1.)*min(uG.x,uG.y); // away: px outside the page's edge
  if(uO.x>.001) o=over(o,uPaper,uO.x*(1.-smoothstep(-2.,26.,away)),0.); // solid wherever there are words, then gone like breath on glass
  o=over(o,uMist,uM.x*(1.-uO.x)*pow(deep,1.7),n);
  float top=exp(-dot(p-uO.zw,p-uO.zw)*uV.x*uV.x/(uG.x*uG.x*.45)); if(uO.x>.001) o=over(o,uBlue,uO.y*uO.x*(.40+.9*top)*(away<6.?exp((away-6.)/16.):exp(-(away-6.)/13.)),n);
  float in_=(1.-q)*uM.y*uV.x; o=over(o,uBlue,(in_>0.?exp(-in_/22.):exp(in_/5.))*uM.w,n);
  vec2 h_=p-uO.zw; float x=length(h_)*uV.x, y=x/uC.y, g=atan(h_.y,h_.x), arm=.5+.5*sin(g*2.-log(y+.12)*3.2+uTurn), arm2=.5+.5*sin(g*3.-log(y+.12)*4.-uTurn*.6); arm=mix(.5,arm*.7+arm2*.3,smoothstep(.12,.55,y));
  float h=(exp(-y*y)*.50+exp(-y/1.15)*.34)*(.55+.95*arm*arm+.12)*uC.x*(1.-smoothstep(uC.y*2.6,uC.y*4.2,x)); o=over(o,uBlue,h,n);
  o=over(o,uHot,(exp(-x*x/(uC.z*uC.z))+.42*exp(-y*y*2.2)*arm*arm*smoothstep(.1,.5,y))*uC.w,n); }`;
const SEG = 220, SU = 72, SV = 12;
/* each shell carries a few parallel lines, balanced about its middle so the whole always sits as one centred sphere.
   shell, place across the shell, weight, how far round it starts. */
const ARCS = [[0, -1, .52, 2.1], [0, -.34, 1, 0], [0, .34, .62, 3.6], [0, 1, .44, 5.0], [1, -.9, .46, 4.2], [1, 0, 1, .6], [1, .9, .50, 2.4], [2, -.8, .50, 1.2], [2, 0, 1, 3.4], [2, .8, .42, 5.2], [3, -.5, .95, .4], [3, .6, .60, 3.3]];
const STRANDS = ARCS.flatMap(a => [-1, -.5, 0, .5, 1].map(f => [...a, f]));

/* ---------- behaviour: one pose per state, for each shell from the outermost in ----------
   axis: what the shell turns about · spin: rad/s · len: half length of its lines, 3.2 is a whole circle · fan: how far apart its lines lie · lat: where on the sphere · r: radius
   w: strength of the lines · heart: strength of the heart · tau: how quickly it takes the pose, s */
const each = v => [v, v, v, v], WOVEN = (t, z) => [0, 1, 2, 3].map(i => { const a = Math.PI * (i / 4 + .125); return [Math.cos(a) * t, Math.sin(a) * t, z]; });
const POSE = {
  /* open and unhurried, all leaning much the same way, so the only thing that stirs is what is said */
  listen: { axis: [[.12, .86, .48], [-.13, .86, .47], [.17, .83, .52], [-.05, .82, .56]], spin: [.10, -.12, .14, -.16], len: each(2.5), fan: [.44, .34, .30, .26], lat: each(0), r: [1, .80, .60, .41], film: .10, w: .95, scat: 1, heart: 1, tau: .46, ball: 1 },
  /* drawn in: ring after ring sinks slowly from the outside into the heart */
  think:  { axis: [[.10, .80, .58], [-.10, .80, .58], [.10, .80, .58], [-.10, .80, .58]], spin: each(.16), len: each(3.2), fan: each(.07), lat: each(0), r: [1, .8, .6, .4], film: 0, w: 1, scat: 0, heart: 1, tau: .40, ball: .84 },
  /* one shared axis, one direction, a steady beat that travels outward; each finished quarter draws one shell nearly round, never quite, so its turning always shows */
  work:   { axis: each([.36, .84, .40]), spin: each(2.1), len: each(1.7), fan: each(.11), lat: [-.36, -.08, .24, .70], r: [1, .86, .72, .58], film: .20, w: 1, scat: 0, heart: 1, tau: .42, ball: 1 },
  /* the question: everything stops, and the shells settle into a still, open bowl that holds the light out to the person */
  ask:    { axis: each([.06, .88, .47]), spin: each(0), len: each(3.2), fan: [.13, .12, .11, .10], lat: [-.02, -.36, -.70, -1.06], r: each(.98), film: .30, w: 1, scat: 0, heart: 1.1, tau: .42, ball: .98 },
  /* yes: the bowl closes into one whole bright sphere, at once */
  yes:    { axis: WOVEN(.8, .6), spin: each(0), len: each(3.2), fan: each(.12), lat: each(0), r: each(.96), film: 0, w: 1, scat: 0, heart: 1.5, tau: .26, ball: .96 },
  done:   { axis: WOVEN(.8, .6), spin: each(0), len: each(3.2), fan: each(.12), lat: each(0), r: each(.96), film: 0, w: .86, scat: 0, heart: 1, tau: .52, ball: .96 },
  /* no: the bowl is put away. Its rings rise together into one level ring, and hold there round a small steady light */
  no:     { axis: each([0, .90, .43]), spin: each(0), len: each(3.2), fan: each(.022), lat: each(0), r: each(.90), film: 0, w: .80, scat: 0, heart: .55, tau: .30, ball: .90, mist: .30 },
  /* nobody answered: the bowl never moves; its light simply goes down */
  ebb:    { axis: each([.06, .88, .47]), spin: each(0), len: each(3.2), fan: [.13, .12, .11, .10], lat: [-.02, -.36, -.70, -1.06], r: each(.98), film: .04, w: .20, scat: 0, heart: .10, tau: 1.5, ball: .98 },
};
/* opened to be read: the rings face the person, then let go of the sphere and run round the page */
const WIDE = { axis: WOVEN(.30, .95), r: [1.0, .985, .97, .955], fan: each(.05) };
const BEAT = 1.15, DRAW = 5.4; /* seconds: one beat of work; one ring's way in while thinking */
const beat = x => { x -= Math.floor(x); return x < .62 ? Math.sin(Math.PI * x / .62) ** 2 : 0; };

function create(host, opt = {}) {
const set = Object.assign({ behind: 'bright', radius: 132, usual: -20, page: 460, place: { right: 264, bottom: 258 }, touch: true, label: 'OpenSky' }, opt);
const box = document.createElement('div'); box.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:10;visibility:hidden';
const cv = document.createElement('canvas'); cv.style.cssText = 'position:absolute;display:block;pointer-events:none';
const pad = document.createElement('div'); pad.style.cssText = 'position:absolute;border-radius:50%;cursor:grab;touch-action:none;-webkit-tap-highlight-color:transparent' + (set.touch ? '' : ';pointer-events:none'); pad.setAttribute('role', 'img'); pad.setAttribute('aria-label', set.label);
const work = document.createElement('div'); work.style.cssText = 'position:absolute;opacity:0;pointer-events:none;overflow:hidden'; work.setAttribute('aria-hidden', 'true');
const words = document.createElement('div'); words.style.cssText = 'display:flow-root;text-wrap:pretty'; work.append(words); box.append(cv, pad, work); host.append(box);
const gl = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true, depth: false, powerPreference: 'low-power' });
const still = matchMedia('(prefers-reduced-motion: reduce)'), ear = new Ear(), hist = [], H = new Float32Array(HN * 4), M = new Float32Array(36), A4 = new Float32Array(16), B4 = new Float32Array(16);
function remember(t) {
  hist.unshift([t, ...ear.syl, ear.pitch * clamp(ear.loud * 2.5)]); while (hist.length > 200) hist.pop();
  for (let i = 0; i < HN; i++) { const age = i * HSTEP, w = .010 + age * .05, o = [0, 0, 0, 0]; let s = 0;
    for (const h of hist) { const d = (t - h[0] - age) / w; if (d > 3) break; if (d < -3) continue; const g = Math.exp(-d * d / 2); for (let j = 0; j < 4; j++) o[j] += h[j + 1] * g; s += g; }
    for (let j = 0; j < 4; j++) H[i * 4 + j] = s > 1e-4 ? o[j] / s * (j < 3 ? 1 - .45 * i / HN : 1) : 0; }
}
const prog = (v, f) => { const p = gl.createProgram(); for (const [t, s] of [[gl.VERTEX_SHADER, v], [gl.FRAGMENT_SHADER, f]]) { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(o)); gl.attachShader(p, o); }
  gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(p)); const u = {}; for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i--;) { const n = gl.getActiveUniform(p, i).name.replace('[0]', ''); u[n] = gl.getUniformLocation(p, n); } return { p, u }; };
let G;
function setup() {
  const buf = (d, t = gl.ARRAY_BUFFER) => { const b = gl.createBuffer(); gl.bindBuffer(t, b); gl.bufferData(t, d, gl.STATIC_DRAW); return b; };
  G = { line: prog(LINE_V, LINE_F), film: prog(FILM_V, FILM_F), haze: prog(HAZE_V, HAZE_F) };
  const l = []; for (let i = 0; i <= SEG; i++) { const t = i / SEG * 2 - 1; l.push(t, -1, t, 1); }
  G.vl = gl.createVertexArray(); gl.bindVertexArray(G.vl); buf(new Float32Array(l)); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  buf(new Float32Array(STRANDS.flat())); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 20, 0); gl.vertexAttribDivisor(1, 1); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 20, 16); gl.vertexAttribDivisor(2, 1);
  const g = [], ix = []; for (let j = 0; j <= SV; j++) for (let i = 0; i <= SU; i++) g.push(i / SU * 2 - 1, j / SV); for (let j = 0; j < SV; j++) for (let i = 0; i < SU; i++) { const a = j * (SU + 1) + i, b = a + SU + 1; ix.push(a, a + 1, b, b, a + 1, b + 1); }
  G.vs = gl.createVertexArray(); gl.bindVertexArray(G.vs); buf(new Float32Array(g)); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); buf(new Uint16Array(ix), gl.ELEMENT_ARRAY_BUFFER); G.ni = ix.length;
  G.vq = gl.createVertexArray(); gl.bindVertexArray(G.vq); buf(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.disable(gl.DEPTH_TEST);
}
setup(); cv.addEventListener('webglcontextlost', e => e.preventDefault()); cv.addEventListener('webglcontextrestored', () => { setup(); size = 0; });

let pal;
function look(o = {}) {
  Object.assign(set, o); const c = getComputedStyle(host), h = n => { const v = c.getPropertyValue(n).trim(); return [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16) / 255); }, m = (a, b, k) => a.map((v, i) => mix(v, b[i], k)), lum = v => v[0] * .3 + v[1] * .59 + v[2] * .11;
  const dark = lum(h('--ink')) > lum(h('--paper')), bright = set.behind !== 'dark', blue = h('--blue'), lit = dark ? h('--ink') : h('--panel'), deep = dark ? h('--paper') : h('--ink');
  /* over a bright screen the lines are fine clear blue with air between them, and whiten at the core where the light runs; over a dark one they are light already */
  pal = bright ? { mist: dark ? m(blue, deep, .15) : blue, blue: dark ? m(blue, deep, .26) : blue, hot: lit, room: lit, mistA: .055, band: .42, veil: .97, rim: .035 }
    : { mist: dark ? deep : m(deep, blue, .06), blue: dark ? blue : m(blue, lit, .34), hot: lit, room: m(dark ? h('--panel') : deep, blue, .05), mistA: .44, band: .40, veil: .95, rim: .13 };
  pal.bright = bright; work.style.color = c.getPropertyValue(bright ? (dark ? '--paper' : '--ink') : (dark ? '--ink' : '--panel')); wake();
}

let state = 'gone', last = 'listen', before_ = 'listen', since = 0, born = 0, T = 0, open = 0, wantOpen = false, press = 0, pressV = 0, down = false, touch = [0, 0], touchAt = [0, 0], over = 0, hover = false, user = [0, 0, 0, 1], spinV = [0, 0];
let awayFor = 0, progress = 0, gleam = 0, gleamW = 0, flash = 0, taken = 0, size = 0, Rpx = 0, cx = 0, cy = 0, leaving = 0, firstPose = true, accord = 0, scat = 1, heartA = 0, ball = 1, mist = 1, grow = 0, away = false, drawn = 0, pw = 0, ph = 0, roll = 0, rollMax = 0, openFor = 0, shape_ = '', mask_ = '', heartW = 1, read = null, rate = 48000, self = 0, who = 'person'; const heard = new Set();
const sh = [...Array(N)].map((_, i) => ({ q: null, a: [.9, 3.6, 5.2, 2.2][i], spin: 0, len: 0, fan: 0, lat: 0, r: 0, film: 0, w: 0, u: [0, 0, 0, 1], here: 0 }));

function go(s) {
  if (!POSE[s] && s !== 'leave') throw Error('unknown state ' + s);
  if (s === state || s === 'leave' && state === 'gone') return;
  if (state === 'gone') { sh.forEach(o => { o.here = 0; o.u = [0, 0, 0, 1]; }); user = [0, 0, 0, 1]; open = 0; wantOpen = false; firstPose = true; accord = 0; gleamW = flash = taken = grow = 0; ball = mist = 1; away = false; born = 0; heartW = 1; ear.reset(); hist.length = 0; }
  before_ = state; leaving = 0; if (s === 'work') progress = 0; if (s === 'yes') { gleam = -1; flash = 1; } if (s === 'done' && before_ !== 'yes') gleam = -1; if (s !== 'yes' && s !== 'done' && s !== 'leave' && !away) taken = 0; if (s === 'think') drawn = 0;
  state = s; since = 0; if (s === 'leave' || s === 'no') setOpen(false);
  box.style.visibility = 'visible'; heard.forEach(f => f(s)); wake();
}
function setOpen(v) { if (state === 'gone') return; wantOpen = v; work.setAttribute('aria-hidden', !v); wake(); }
/* what was being read is taken into the heart, and the page closes back into the sphere */
function gather() { if (state !== 'gone' && open > 0) { away = true; awayFor = 0; } }
function hear(f, sr = 48000, from = 'person') { read = f; rate = sr; if (f) who = from; }

function step(dt) {
  if (state === 'gone') return;
  T += dt; since += dt; born += dt; const calm = still.matches;
  ear.usual = set.usual; if (read) read(ear.buf); else ear.buf.fill(0); ear.hear(ear.buf, rate, dt); self = toward(self, who === 'self' ? 1 : 0, dt, .06); remember(T);
  if (state === 'yes' || state === 'done') { progress = 1; if (wantOpen && state === 'yes' && since > .42) setOpen(false); }
  if (away) { awayFor += dt; if (wantOpen && awayFor > .42) setOpen(false); if (!wantOpen && open === 0) { away = false; taken = 0; } }
  openFor = wantOpen && !away ? openFor + dt : 0; if (openFor > 3.5 && !down && rollMax > 0) roll = Math.min(rollMax, roll + dt * 24); if (!wantOpen && open === 0) roll = 0; /* a long letter moves on by itself at reading pace */
  taken = away || state === 'yes' || taken > .01 && (state === 'done' || state === 'leave') ? toward(taken, 1, dt, .20) : 0; flash = toward(flash, 0, dt, .55);

  open = toward(open, wantOpen ? 1 : 0, dt, calm ? .01 : .26); if (Math.abs(open - (wantOpen ? 1 : 0)) < .0015) open = wantOpen ? 1 : 0;
  const pt = down ? 1 : 0; if (calm) press = pt; else for (let k = 0; k < 4; k++) { const h = dt / 4; pressV += ((pt - press) * 620 - pressV * (down ? 46 : 26)) * h; press += pressV * h; }
  over = toward(over, hover || down ? 1 : 0, dt, hover || down ? .045 : .35); touch[0] = toward(touch[0], touchAt[0], dt, .035); touch[1] = toward(touch[1], touchAt[1], dt, .035);
  if (!down) { spinV[0] = toward(spinV[0], 0, dt, .55); spinV[1] = toward(spinV[1], 0, dt, .55); user = qNorm(qMul(qAxis(spinV[1], spinV[0], 0, Math.hypot(...spinV) * dt), user)); user = qSlerp(user, [0, 0, 0, 1], 1 - Math.exp(-dt / (open > .3 ? .5 : 3.2))); }

  if (state !== 'leave') last = state; const P = POSE[last], wide = wantOpen, tau = firstPose ? 1e-6 : wide ? .15 : P.tau, voice = ear.body * (1 - self), quiet = last === 'ask' || last === 'ebb', whole_ = last === 'yes' || last === 'done';
  if (state === 'leave') leaving += dt; let alive = false; drawn += dt / DRAW;
  /* loudness: the whole sphere swells with it, quickly up and slowly down */
  const full = calm || self > .5 ? 0 : ear.level; grow = toward(grow, full, dt, full > grow ? .05 : .22); ball = mix(ball, P.ball, 1 - Math.exp(-dt / tau)); mist = mix(mist, P.mist ?? 1, 1 - Math.exp(-dt / tau));
  sh.forEach((o, i) => {
    /* arriving: from the centre out. leaving: from the outside in, each line withdrawing along itself */
    if (state === 'leave' && leaving > i * .09) o.here = clamp(o.here - dt / (calm ? .3 : .72)); else if (born > (N - 1 - i) * .10 || o.here > 0) o.here = clamp(o.here + dt / (calm ? .35 : 1.05));
    if (o.here > 0) alive = true;
    const w = i * 1.7, A = wide ? WIDE.axis[i] : P.axis[i], sway = calm || quiet || whole_ ? 0 : wide ? .05 : last === 'work' ? .02 : .07;
    const pr = wide && !quiet && !calm ? T * .10 : 0, ca = Math.cos(pr), sa = Math.sin(pr); /* opened, the weave itself goes slowly round */
    const B = wide ? [A[0] * ca - A[1] * sa, A[0] * sa + A[1] * ca, A[2]] : A;
    const ax = [B[0] + sway * Math.sin(T * .21 + w), B[1] + sway * Math.sin(T * .17 + w * 2.1), B[2] + sway * .6 * Math.sin(T * .13 + w)];
    const q = qFromY(ax), k = 1 - Math.exp(-dt / tau); o.q = o.q && !firstPose ? qSlerp(o.q, q, k) : q;
    const whole = last === 'work' ? soft(progress * N - i) : 0;
    o.spin = mix(o.spin, calm ? 0 : P.spin[i] * (last === 'work' ? .45 + 1.5 * beat(T / BEAT) : 1 + voice * .5) * (wide ? 0 : 1), 1 - Math.exp(-dt / Math.min(tau, last === 'work' ? .09 : .3)));
    if (whole_) o.a = toward(o.a, Math.round(o.a / TAU) * TAU, dt, .7); else o.a += o.spin * dt; if (last === 'work' && i) { const lag = sh[0].a - i * 1.45 - o.a; o.a += (lag - Math.round(lag / TAU) * TAU) * (1 - Math.exp(-dt / .35)); } /* each shell follows the one outside it, like a slow turning stair */
    o.len = mix(o.len, wide ? 3.2 : mix(P.len[i], 2.45, whole), firstPose ? 1 : 1 - Math.exp(-dt / Math.min(tau + .04, .5))); o.fan = mix(o.fan, wide ? WIDE.fan[i] : P.fan[i], k); o.lat = mix(o.lat, wide ? 0 : P.lat[i], k);
    let goal = wide ? WIDE.r[i] : P.r[i], seen = 1;
    if (last === 'think' && !wide && !calm) { const x = drawn + i / N, f = x - Math.floor(x); goal = 1 - .86 * f; seen = soft(f / .16 + (x < 1 && i === 0 ? 1 : 0)) * soft((1 - f) / .22); if (f < .05 && x > 1) o.r = goal; } /* sinks in, goes out in the heart, begins again outside */
    o.r = mix(o.r, goal, last === 'think' ? 1 - Math.exp(-dt / .12) : k); o.seen = mix(o.seen ?? 1, seen, 1 - Math.exp(-dt / (last === 'think' ? .05 : .30))); o.film = mix(o.film, wide ? .10 : P.film, k); o.w = mix(o.w, P.w, k);
    o.u = qSlerp(o.u, user, 1 - Math.exp(-dt / (.03 + i * .075)));
  });
  accord = toward(accord, whole_ ? 1 : 0, dt, P.tau); scat = mix(scat, wide ? 0 : P.scat, firstPose ? 1 : 1 - Math.exp(-dt / Math.min(tau, .5))); heartW = mix(heartW, P.heart, 1 - Math.exp(-dt / Math.min(tau, 1.2))); firstPose = false;
  /* one light that travels: inward while thinking, steadily round while working, once round when it is agreed or finished */
  if (calm) gleamW = 0; else if (state === 'think') gleamW = toward(gleamW, .8, dt, .5); else if (state === 'work') { gleam += dt * .7; gleamW = toward(gleamW, .9, dt, .5); }
  else if (state === 'yes') { gleam = Math.min(1, -1 + 2 * soft((since - .1) / 1.3)); gleamW = toward(gleamW, since < 1.3 ? 1 : 0, dt, .14); }
  else if (state === 'done' && before_ !== 'yes') { gleam = Math.min(1, -1 + 2 * soft((since - .7) / 1.7)); gleamW = toward(gleamW, since > .6 && since < 2.2 ? 1 : 0, dt, .25); } else gleamW = toward(gleamW, 0, dt, .22);

  const swell = 1 + (1 - open) * (.27 * grow + .035 * grow * Math.max(...ear.syl)), breath = calm || quiet || whole_ ? 0 : Math.sin(T * TAU / 6.4) * (last === 'listen' ? .018 : .008);
  for (let i = 0; i < N; i++) { const o = sh[i], e = calm ? 1 : state === 'leave' ? soft(o.here) : ease(o.here);
    const lean = qAxis(-touch[1], touch[0], 0, over * (calm ? 0 : .16) * (1 - .15 * i) * (1 - open * .6)); qMat(qMul(o.u, qMul(lean, qMul(o.q, qAxis(0, 1, 0, o.a)))), M, i);
    const out = state === 'leave' ? 1 + (1 - e) * .16 : .50 + .50 * e;
    A4.set([o.r * out * (1 + breath * (1 - i * .15)) * swell * (last === 'work' && !calm ? 1 + .17 * (1 - open) * beat(T / BEAT - (N - 1 - i) * .13) : 1) * (1 + (calm ? 0 : flash * .05 * (1 - open))) * (1 - .075 * press * (1 + i * .25)), clamp(o.len * (.12 + .88 * e), .02, Math.PI), o.fan, o.lat], i * 4);
    const alpha = state === 'leave' ? soft(o.here * 1.4) : soft(o.here * 3 + (o.here > 0 ? .25 : 0)), g = state === 'think' ? 0 : state === 'work' ? ((gleam - i * .16) % 2 + 3) % 2 - 1 : gleam;
    B4.set([o.w * alpha * o.seen * (last === 'work' && !calm ? (pal.bright ? 1.15 : .85) + .55 * beat(T / BEAT - (N - 1 - i) * .13) : 1) * (1 + .35 * grow) * (calm ? 1 + voice * .5 : 1), o.film, g, state === 'think' ? gleamW * Math.pow(Math.max(0, Math.sin((T * .55 - i * .22) * Math.PI)), 6) : gleamW], i * 4); }
  heartA += calm ? 0 : dt * (quiet || whole_ ? .25 + ear.loud * 1.6 : state === 'think' ? 1.5 : .6 + ear.loud * 2.2);
  if (!alive && state === 'leave') { state = 'gone'; box.style.visibility = 'hidden'; heard.forEach(f => f('gone')); }
}

function draw() {
  const vw = host.clientWidth, vh = host.clientHeight, small = Math.min(set.radius, vw * .3), o = soft(open), dpr = Math.min(2, devicePixelRatio || 1);
  if (open > 0 || wantOpen) sheet(vw, vh); const big = Math.max(60, Math.min(pw, ph));
  Rpx = mix(small, big, o); cx = mix(vw - Math.max(small * 1.4, Math.min(set.place.right, vw * .24)), vw / 2, o); cy = mix(vh - Math.max(small * 1.4, Math.min(set.place.bottom, vh * .4)), vh / 2, o);
  const wide = open > 0 || wantOpen, nw = 2 * Math.ceil(wide ? Math.max(pw + 96, small * 1.62) : small * 1.62), nh = 2 * Math.ceil(wide ? Math.max(ph + 96, small * 1.62) : small * 1.62), key = nw + 'x' + nh + '@' + dpr;
  if (key !== size) { size = key; cv.width = Math.round(nw * dpr); cv.height = Math.round(nh * dpr); cv.style.width = nw + 'px'; cv.style.height = nh + 'px'; cv.style.left = -nw / 2 + 'px'; cv.style.top = -nh / 2 + 'px'; }
  box.style.transform = `translate(${cx}px,${cy}px)`; const t = pad.style, tw = mix(small * 1.06, pw, o), th = mix(small * 1.06, ph, o); t.width = tw * 2 + 'px'; t.height = th * 2 + 'px'; t.left = -tw + 'px'; t.top = -th + 'px';
  gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); if (state === 'gone') return;
  const calm = still.matches, here = sh.reduce((a, s) => a + soft(s.here), 0) / N, V = [Rpx, 0, dpr, calm ? 0 : 1 - self], X = [nw / 2, nh / 2, (.30 + 2.5 * ear.level) * (pal.bright ? .85 : 1), .45 + 1.1 * ear.level], G4 = [Math.max(pw, 1), Math.max(ph, 1), o, calm ? 0 : T], br = pal.bright;
  const live = calm ? 0 : Math.max(ear.loud * .45, ear.syl[0], ear.syl[1], ear.syl[2] * .8), throb = calm ? 0 : last === 'work' ? .45 * beat(T / BEAT + .12) - .1 : last === 'think' ? .16 * beat(drawn * N + .25) : .07 * Math.sin(T * TAU / 6.4), glow = (1 + throb) * heartW * (last === 'listen' ? .82 + .5 * grow : 1) + flash * .5, ks = mix(Rpx / 132, 1.1, o), wide_ = live * (self > .5 ? 1.5 : .35 + 1.7 * grow) + grow * .6 + flash * .7, dim = clamp(heartW * 1.6, .25);
  const swell_ = 1 + .27 * grow * (1 - o), haze = heart => { gl.useProgram(G.haze.p); const u = G.haze.u; gl.bindVertexArray(G.vq); gl.uniform4fv(u.uV, V); gl.uniform4fv(u.uX, X); gl.uniform4fv(u.uG, G4);
    gl.uniform4f(u.uM, heart ? 0 : pal.mistA * here * dim * mist * (1 + .55 * grow), Math.max(.05, ball * swell_ * (.5 + .5 * here)) * 1.02, 0, heart ? 0 : pal.rim * here * dim * mist * (1 - o));
    gl.uniform4f(u.uO, o, heart ? 0 : pal.band * here * (1 + grow), 0, (ph + 4) / Rpx * o);
    gl.uniform4f(u.uC, heart ? (br ? .80 : .78) * glow * (1 + (br ? .15 : .55) * live) * here : 0, (br ? 13 + 4 * wide_ : 18 + 14 * wide_) * ks, (br ? 4.2 + 3 * wide_ : 4.6 + 5.4 * wide_) * ks, heart ? clamp(.88 * glow + .4 * live) * here : 0);
    gl.uniform1f(u.uTurn, -heartA % (TAU * 10)); gl.uniform3fv(u.uMist, pal.mist); gl.uniform3fv(u.uPaper, pal.room); gl.uniform3fv(u.uBlue, pal.blue); gl.uniform3fv(u.uHot, pal.hot); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); };
  haze(false); let u;
  const shape = u => { gl.uniformMatrix3fv(u.uR, false, M); gl.uniform4fv(u.uA, A4); gl.uniform4fv(u.uB, B4); gl.uniform4fv(u.uH, H); gl.uniform1f(u.uScat, scat); gl.uniform4f(u.uTouch, touch[0], touch[1], over * (calm ? 0 : .55 + .75 * press) * (1 - o * .7), 1 - .1 * o); gl.uniform4fv(u.uV, V); gl.uniform4fv(u.uX, X); gl.uniform4fv(u.uG, G4); };
  gl.useProgram(G.film.p); u = G.film.u; shape(u); gl.uniform3fv(u.uBlue, pal.blue); gl.bindVertexArray(G.vs); for (let i = N; i--;) { gl.uniform1i(u.uS, i); gl.uniform4f(u.uB1, B4[i * 4], B4[i * 4 + 1] * (br ? .22 : 1) * (1 - o), 0, 0); gl.drawElements(gl.TRIANGLES, G.ni, gl.UNSIGNED_SHORT, 0); }
  gl.useProgram(G.line.p); u = G.line.u; shape(u); gl.uniform3fv(u.uBlue, pal.blue); gl.uniform3fv(u.uHot, pal.hot); gl.uniform1f(u.uBright, br ? 1 : 0); gl.uniform1f(u.uBr, br ? 1 : 0); gl.bindVertexArray(G.vl);
  for (const bloom of [1, 0]) { gl.uniform4f(u.uP, mix(1, 1.15, o) * (br ? 1.22 : 1), mix(2.4, .5, accord), mix(br ? .42 : .26, .80, accord), bloom); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (SEG + 1) * 2, STRANDS.length); }
  haze(true); /* the heart shines through whatever passes in front of it */
  /* the words appear once the page is there for them; gathered, they are taken into the heart */
  const k = soft((o - .78) / .22) * (1 - soft(taken * 1.15)); work.style.opacity = k.toFixed(3); const fade = rollMax ? `linear-gradient(rgba(0,0,0,${roll > 1 ? 0 : 1}),#000 ${Math.min(32, roll)}px,#000 calc(100% - ${Math.min(32, rollMax - roll)}px),rgba(0,0,0,${rollMax - roll > 1 ? 0 : 1}))` : ''; if (fade !== mask_) work.style.webkitMaskImage = work.style.maskImage = mask_ = fade;
  words.style.transform = roll ? `translateY(${-roll}px)` : ''; work.style.transform = taken > .001 && !calm ? `translateY(${-taken * ph}px) scale(${1 - .9 * taken})` : '';
}
/* the page takes its size from the words, at their own reading size: as near to square as they allow, never wider than is easy to read. Only what cannot fit the screen moves on inside it. */
function sheet(vw, vh) {
  const id = vw + '|' + vh + '|' + words.textContent.length + '|' + words.childElementCount; if (id === shape_) return; shape_ = id;
  const most = Math.min(set.page, (vw - 76) / 1.307), tall = (vh - 92) / 1.307; let w = Math.min(220, most), h = 0; words.style.width = w + 'px';
  for (; ; w = Math.min(most, w + 20)) { words.style.width = w + 'px'; h = words.offsetHeight; if (h <= w * .82 || w >= most) break; }
  const range = document.createRange(); range.selectNodeContents(words); const ink = Math.min(w, Math.ceil(Math.max(...[...range.getClientRects()].filter(r => r.width).map(r => r.right), 0) - words.getBoundingClientRect().left) || w); if (!taken && ink < w - 6) w = ink + 2; words.style.width = w + 'px'; h = words.offsetHeight;
  const show = Math.min(h, tall); rollMax = Math.max(0, h - show); pw = Math.min((vw - 72) / 2, Math.max(1.307 * w / 2, w / 2 + 46)); ph = Math.max(1.307 * show / 2, show / 2 + 54);
  work.style.width = w + 'px'; work.style.left = -w / 2 + 'px'; work.style.height = show + 'px'; work.style.top = -show / 2 + 'px';
}

/* ---------- runs only while there is something to see ---------- */
let raf = 0, before = 0, frozen = false;
function frame(now) { raf = 0; const dt = before ? clamp((now - before) / 1000, .001, .05) : 1 / 60; before = now; step(dt); draw(); if (state !== 'gone' && !frozen) raf = requestAnimationFrame(frame); else before = 0; }
function wake() { if (!raf && !frozen && !document.hidden && state !== 'gone') { before = 0; raf = requestAnimationFrame(frame); } }
const seen = () => { if (document.hidden) { cancelAnimationFrame(raf); raf = 0; } else wake(); }; document.addEventListener('visibilitychange', seen);

/* ---------- touch: it leans to the hand, turns with it, and a tap opens it ---------- */
let moved = 0, lx = 0, ly = 0, lt = 0; const place = e => { const b = host.getBoundingClientRect(); touchAt = [(e.clientX - b.left - cx) / Rpx, -(e.clientY - b.top - cy) / Rpx]; };
if (set.touch) {
  pad.addEventListener('pointerenter', e => { place(e); touch = [...touchAt]; hover = true; }); pad.addEventListener('pointerleave', () => hover = false);
  pad.addEventListener('pointerdown', e => { if (e.button) return; pad.setPointerCapture(e.pointerId); down = true; moved = 0; lx = e.clientX; ly = e.clientY; lt = e.timeStamp; spinV = [0, 0]; place(e); wake(); });
  pad.addEventListener('pointermove', e => { place(e); if (!down) return; const dx = e.clientX - lx, dy = e.clientY - ly, dt = Math.max(4, e.timeStamp - lt) / 1000; moved += Math.hypot(dx, dy); lx = e.clientX; ly = e.clientY; lt = e.timeStamp; if (moved < 4) return;
    if (wantOpen) { roll = clamp(roll - dy, 0, rollMax); openFor = 0; return; }
    user = qNorm(qMul(qAxis(dy, dx, 0, Math.hypot(dx, dy) / Rpx), user)); spinV = [mix(spinV[0], clamp(dx / Rpx / dt, -7, 7), .4), mix(spinV[1], clamp(dy / Rpx / dt, -7, 7), .4)]; });
  pad.addEventListener('pointerup', e => { if (!down) return; down = false; if (e.timeStamp - lt > 90) spinV = [0, 0]; if (moved < 4 && state !== 'leave') setOpen(!wantOpen); }); pad.addEventListener('pointercancel', () => down = false);
  pad.addEventListener('wheel', e => { if (!wantOpen || !rollMax) return; e.preventDefault(); roll = clamp(roll + e.deltaY, 0, rollMax); openFor = 0; }, { passive: false });
}
look();
return { go, setOpen, gather, hear, look, ear, content: words, canvas: cv, on: f => { heard.add(f); return () => heard.delete(f); }, get state() { return state; }, get opened() { return wantOpen; }, get progress() { return progress; }, set progress(v) { progress = clamp(v); }, get centre() { return { x: cx, y: cy, r: Rpx }; },
  clear() { state = 'gone'; read = null; box.style.visibility = 'hidden'; },
  destroy() { state = 'gone'; cancelAnimationFrame(raf); document.removeEventListener('visibilitychange', seen); gl.getExtension('WEBGL_lose_context')?.loseContext(); box.remove(); },
  /* for stills and measuring: hold the clock and step by hand */
  freeze(v) { frozen = v; if (v) { cancelAnimationFrame(raf); raf = 0; } else wake(); }, step, draw };
}
/* a person's usual loudness, dB, from any second or more of their ordinary speech: pass it as `usual` */
function usual(x, sr) { const n = Math.round(sr * .010), a = []; for (let i = 0; i + n <= x.length; i += n) { let e = 0; for (let j = i; j < i + n; j++) e += x[j] * x[j]; a.push(10 * Math.log10(e / n + 1e-9)); } a.sort((p, q) => p - q); const s = a.filter(v => v > a[a.length - 1] - 30); return s[Math.floor(s.length * .72)]; }
return { create, usual, states: [...Object.keys(POSE), 'leave'] };
})();
if (typeof module !== 'undefined') module.exports = OpenSkyForm;
