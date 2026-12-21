import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Outlet, Route, Routes } from 'react-router-dom';
import { AuthProvider } from './auth/AuthContext';
import { ProtectedRoute } from './auth/ProtectedRoute';
import { AppLayout } from './components/AppLayout';
import { ToastProvider } from './components/Toast';
import { ConfirmProvider } from './components/Confirm';
import { AccountPage } from './pages/AccountPage';
import { HomePage } from './pages/HomePage';
import { PasswordResetPage } from './pages/PasswordResetPage';
import { LoginPage } from './pages/LoginPage';
import { UsersPage } from './pages/UsersPage';
import { InvitationPage } from './pages/InvitationPage';
import { ClientsPage } from './pages/ClientsPage';
import { ClientDetailPage } from './pages/ClientDetailPage';
import { IssuerPage } from './pages/IssuerPage';
import { WorkTicketsPage } from './pages/WorkTicketsPage';
import { InvoicesPage } from './pages/InvoicesPage';
import { InvoiceFormPage } from './pages/InvoiceFormPage';
import { InvoiceDetailPage } from './pages/InvoiceDetailPage';
import { ProductsPage } from './pages/ProductsPage';
import { PurchasesPage } from './pages/PurchasesPage';
import { InvoicePdfViewer } from './pages/invoices/InvoicePdfViewer';
import { INVOICE_PDF_VIEWER_PATH } from './lib/invoice-pdf';
import { applyTheme, resolveInitialTheme } from './lib/theme';
import './index.css';

// Applique le thème avant le rendu pour éviter un flash.
applyTheme(resolveInitialTheme());

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Élément racine #root introuvable.');
}

const app = (
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <ToastProvider>
          <ConfirmProvider>
        <Routes>
          {/* Route publique */}
          <Route path="/login" element={<LoginPage />} />
          <Route path="/invitation" element={<InvitationPage />} />

          <Route path="/mot-de-passe-oublie" element={<PasswordResetPage confirm={false} />} />
          <Route path="/reinitialisation" element={<PasswordResetPage confirm />} />

          {/* Routes protégées sous la coquille d'application */}
          <Route
            element={
              <ProtectedRoute>
                <AppLayout />
              </ProtectedRoute>
            }
          >
            <Route path="/produits" element={<ProductsPage />} />
            <Route path="/bons-de-travail" element={<WorkTicketsPage />} />
            <Route path="/invoices" element={<InvoicesPage />} />
            <Route path="/invoices/:id" element={<InvoiceDetailPage />} />
            <Route
              element={
                <div className="mx-auto w-full max-w-4xl">
                  <Outlet />
                </div>
              }
            >
              <Route path="/" element={<HomePage />} />
              <Route path="/compte" element={<AccountPage />} />
              <Route path="/clients" element={<ClientsPage />} />
              <Route path="/clients/:id" element={<ClientDetailPage />} />
              <Route path="/achats" element={<PurchasesPage />} />
              <Route path="/invoices/new" element={<InvoiceFormPage />} />
              <Route path="/invoices/:id/edit" element={<InvoiceFormPage />} />
              <Route
                path="/issuer"
                element={
                  <ProtectedRoute requiredRole="ADMIN">
                    <IssuerPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/users"
                element={
                  <ProtectedRoute requiredRole="ADMIN">
                    <UsersPage />
                  </ProtectedRoute>
                }
              />
            </Route>
          </Route>
        </Routes>
          </ConfirmProvider>
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);

createRoot(rootElement).render(
  window.location.pathname === INVOICE_PDF_VIEWER_PATH ? <InvoicePdfViewer /> : app,
);
