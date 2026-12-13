struct Fragment {
    @builtin(position) position: vec4f,
    @location(0) paint: vec4f,
    @location(1) data: vec4f,
}

@vertex
fn vs(@location(0) pos: vec4f, @location(1) paint: vec4f, @location(2) data: vec4f) -> Fragment {
    return Fragment(pos, paint, data);
}

fn hash(p: vec2f) -> f32 {
    let v = fract(vec3f(p.xyx) * 0.1031);
    let a = v + dot(v, v.yzx + 33.33);
    return fract((a.x + a.y) * a.z);
}

fn sky(f: Fragment) -> vec3f {
    let aspect = f.paint.x;
    let theme = f.paint.y;
    let time = f.paint.z;
    let p = vec2f(f.data.x * aspect, f.data.y - 0.31);
    let maze = f.data.z > 0.5;
    let h = abs(p.y);
    var zenith = vec3f(0.21, 0.085, 0.50);
    var mid = vec3f(0.89, 0.24, 0.61);
    var haze = vec3f(1.0, 0.57, 0.34);
    var disk = vec3f(1.,0.95,0.61);
    if theme == 1. {
        zenith = vec3f(0.015,0.085,0.26);
        mid = vec3f(0.10,0.43,0.65);
        haze = vec3f(0.38,0.96,0.91);
        disk = vec3f(0.87,1.,1.);
    }
    if theme == 2. {
        zenith = vec3f(0.018,0.01,0.13);
        mid = vec3f(0.17,0.12,0.48);
        haze = vec3f(0.82,0.37,0.96);
        disk = vec3f(1.,0.78,0.92);
    }
    var skyColor = mix(haze, mid, smoothstep(0.0,0.32,h));
    skyColor = mix(skyColor,zenith,smoothstep(0.1,0.8,h));
    let star = vec2f(p.x,h)*34.;
    let id = floor(star);
    let coord = fract(star)-vec2f(hash(id),hash(id+42.));
    let strength = hash(id+98.);
    skyColor += smoothstep(0.71,1.,strength)*(1.-smoothstep(0.01,0.088,length(coord)))*smoothstep(0.02,0.4,h);
    let center = vec2f(select(0.2,-0.59*aspect,maze),select(0.27,0.42,maze));
    let q = vec2f(p.x,h) - center;
    let d = length(q);
    let r = select(0.206,0.145,maze);
    skyColor += disk * (0.24*exp(-3.5*d)+0.39*exp(-28.*abs(d-r)));
    if theme == 1. {
        let u = sin(p.x*6.+time*0.1)*0.09+sin(p.x*3.-1.1)*0.13;
        let band = h-0.41-u;
        skyColor += vec3f(.12,.58,.32) * exp(-abs(band)*7.)*(.8+.2*sin(p.x*89.+h*19.));
    }
    var body = mix(disk, vec3f(1.), smoothstep(-r,r,q.y));
    var mask = 1. - smoothstep(r-0.003,r,d);
    if theme == 0. && q.y < 0.0 {
        mask *= smoothstep(-0.04,0.04,fract(q.y*32.) + q.y*2.4);
    } else if theme==2. {
        body = mix(mid,disk,clamp(0.65-q.x*2.5+q.y*2.0+0.05*sin(90.*q.y-19.*q.x),0.,1.));
        let a = length(vec2f(q.x,(q.y-0.28*q.x)*5.1));
        let band = smoothstep(.222,.227,a)*(1.-smoothstep(.294,.301,a));
        if q.y<q.x*0.28 || mask<0.5 {skyColor+=band*vec3f(.86,.64,1.);mask*=1.-band;}
    }
    skyColor = mix(skyColor,body,mask);
    if maze {return skyColor * mix(.52,.96,smoothstep(-1.1,.47,p.y));}
    if p.y<0. {
        let wave = hash(floor(vec2f(p.x*10./(h+.12), 135./(h+.34) + time*7.)));
        let light = exp(-abs(q.x)*4.5);
        let reflection = mix(vec3f(.085,.047,.21),skyColor,0.42+0.35*wave);
        return mix(reflection,zenith*.53,smoothstep(.07,1.34,h)) + disk*light*wave*wave*0.43;
    }
    return skyColor;
}

fn shade(f: Fragment) -> vec4f {
    if f.paint.a<0. { return vec4f(sky(f),1.); }
    if f.paint.a>1. {
        let r = length(f.data.xy);
        if r >= 1. { discard; }
        if f.paint.a>2.5 {
            let normal = vec3f(f.data.xy, sqrt(1.-r*r));
            let light = normalize(vec3f(-.4,.6,.69));
            let lit = clamp(dot(normal,light),0.,1.);
            let gloss = pow(lit,56.);
            return vec4f(f.paint.rgb*(0.25+0.74*lit)+gloss+vec3f(.23,.26,.38)*pow(r,5.),1.);
        }
        return vec4f(f.paint.rgb, f.data.z*pow(1.-r,2.));
    }
    return f.paint;
}

@fragment fn display(f: Fragment) -> @location(0) vec4f {return shade(f);}
@fragment fn linear(f: Fragment) -> @location(0) vec4f {
    let c = shade(f);
    return vec4f(pow(max(vec3f(0.),c.rgb),vec3f(2.2)),c.a);
}
