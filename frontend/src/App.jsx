import { Navigate, Route, Routes } from 'react-router-dom';
import { ProtectedRoute } from './components/ProtectedRoute.jsx';
import { PublicOnlyRoute } from './components/PublicOnlyRoute.jsx';
import { LoginPage } from './pages/LoginPage.jsx';
import { RegisterPage } from './pages/RegisterPage.jsx';
import { ForgotPasswordPage } from './pages/ForgotPasswordPage.jsx';
import { ConfirmDebtPage } from './pages/ConfirmDebtPage.jsx';
import { DisputeDebtPage } from './pages/DisputeDebtPage.jsx';
import { DashboardPage } from './pages/DashboardPage.jsx';
import { CustomersPage } from './pages/CustomersPage.jsx';
import { CustomerDetailPage } from './pages/CustomerDetailPage.jsx';
import { DebtsPage } from './pages/DebtsPage.jsx';
import { DebtDetailPage } from './pages/DebtDetailPage.jsx';
import { PaymentsPage } from './pages/PaymentsPage.jsx';
import { PaymentDetailPage } from './pages/PaymentDetailPage.jsx';
import { AccountSettingsPage } from './pages/AccountSettingsPage.jsx';

function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/dashboard" replace />} />
      <Route
        path="/login"
        element={
          <PublicOnlyRoute>
            <LoginPage />
          </PublicOnlyRoute>
        }
      />
      <Route
        path="/register"
        element={
          <PublicOnlyRoute>
            <RegisterPage />
          </PublicOnlyRoute>
        }
      />
      <Route
        path="/forgot-password"
        element={
          <PublicOnlyRoute>
            <ForgotPasswordPage />
          </PublicOnlyRoute>
        }
      />
      <Route path="/confirm" element={<ConfirmDebtPage />} />
      <Route path="/dispute" element={<DisputeDebtPage />} />
      <Route
        path="/dashboard"
        element={
          <ProtectedRoute>
            <DashboardPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/customers"
        element={
          <ProtectedRoute>
            <CustomersPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/customers/:id"
        element={
          <ProtectedRoute>
            <CustomerDetailPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/debts"
        element={
          <ProtectedRoute>
            <DebtsPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/debts/:id"
        element={
          <ProtectedRoute>
            <DebtDetailPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/payments"
        element={
          <ProtectedRoute>
            <PaymentsPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/payments/:id"
        element={
          <ProtectedRoute>
            <PaymentDetailPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/settings"
        element={
          <ProtectedRoute>
            <AccountSettingsPage />
          </ProtectedRoute>
        }
      />
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
}

export default App;
