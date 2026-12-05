import { Routes, Route } from 'react-router-dom';
import App from './App';
import Landing from './landing/Landing';
import { AuthCallback } from './auth/AuthCallback';
import { LoginPage } from './auth/LoginPage';
import { RequireAuth } from './auth/RequireAuth';

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/auth/callback" element={<AuthCallback />} />
      <Route path="/app/*" element={<RequireAuth><App /></RequireAuth>} />
    </Routes>
  );
}
