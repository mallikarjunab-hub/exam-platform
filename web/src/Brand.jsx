import React, { useState } from 'react';
import { BRAND } from './brand.js';

export function Logo({ org, size }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className={'logo-chip' + (size ? ' ' + size : '')}>
      {broken ? <span className="wordmark">{org.short}</span>
        : <img src={org.logo} alt={org.name} onError={() => setBroken(true)} />}
    </span>
  );
}

export function LogoRow({ size }) {
  return (
    <div className="panel-logos">
      <Logo org={BRAND.orgs[0]} size={size} />
      <span className="panel-x">×</span>
      <Logo org={BRAND.orgs[1]} size={size} />
    </div>
  );
}

export function BrandPanel({ facts }) {
  return (
    <aside className="brandpanel">
      <div className="panel-glow" aria-hidden="true" />
      <LogoRow />
      <div className="panel-head">
        <h1>{BRAND.title}</h1>
        <p>{BRAND.tagline}</p>
      </div>
      <div className="panel-facts">
        {facts.map((f, i) => (
          <div key={i} className={f.on === false ? 'off' : ''}><span className="dot" />{f.text || f}</div>
        ))}
      </div>
      <div className="panel-foot">{BRAND.foot}</div>
    </aside>
  );
}

export function AuthShell({ facts, children }) {
  return (
    <div className="authshell">
      <BrandPanel facts={facts} />
      <div className="formpanel"><div className="formpanel-inner">{children}</div></div>
    </div>
  );
}
