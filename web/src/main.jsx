import React from 'react';
import { createRoot } from 'react-dom/client';
import Student from './Student.jsx';
import Admin from './Admin.jsx';
import './styles.css';

function App() {
  const [hash, setHash] = React.useState(location.hash);
  React.useEffect(() => {
    const f = () => setHash(location.hash);
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return hash.startsWith('#/admin') ? <Admin /> : <Student />;
}

createRoot(document.getElementById('root')).render(<App />);
