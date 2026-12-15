import { Suspense, lazy, useState } from 'react';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { LoginPage } from './components/LoginPage';
import { Layout } from './components/Layout';
import { DashboardModule } from './modules/DashboardModule';
import { isAdminKey, isSystemsKey, useModuleAccess } from './lib/permissions';

// Módulos pesados cargados bajo demanda: reducen el bundle inicial (antes ~3.4 MB en un solo chunk).
const AdminModule = lazy(() => import('./modules/AdminModule').then((m) => ({ default: m.AdminModule })));
const EvaluationsModule = lazy(() => import('./modules/EvaluationsModule').then((m) => ({ default: m.EvaluationsModule })));
const EvaluationsManagement = lazy(() => import('./modules/admin/EvaluationsManagement'));
const ResultsModule = lazy(() => import('./modules/ResultsModule').then((m) => ({ default: m.ResultsModule })));
const VafAnalyticsModule = lazy(() => import('./modules/admin/VafAnalyticsModule'));
const ReportsManagement = lazy(() => import('./modules/admin/ReportsManagement').then((m) => ({ default: m.ReportsManagement })));
const UserGuideModule = lazy(() => import('./modules/UserGuideModule').then((m) => ({ default: m.UserGuideModule })));
const TechnicalReportViewer = lazy(() => import('./modules/TechnicalReportViewer').then((m) => ({ default: m.TechnicalReportViewer })));
const MySelfEvaluationsModule = lazy(() => import('./modules/selfeval/MySelfEvaluationsModule'));
const PrismaReport = lazy(() => import('./modules/PrismaReport'));
const MyCollaboratorsModule = lazy(() => import('./modules/MyCollaboratorsModule').then((m) => ({ default: m.MyCollaboratorsModule })));
const ExportModule = lazy(() => import('./modules/ExportModule'));
const PrintReportModule = lazy(() => import('./modules/evaluator/PrintReportModule'));
const FeedbackModule = lazy(() => import('./modules/feedback/FeedbackModule').then((m) => ({ default: m.FeedbackModule })));
const PlanMejoraModule = lazy(() => import('./modules/plan/PlanMejoraModule').then((m) => ({ default: m.PlanMejoraModule })));
const SupervisionPlanesModule = lazy(() => import('./modules/plan/SupervisionPlanesModule').then((m) => ({ default: m.SupervisionPlanesModule })));
const CorreosModule = lazy(() => import('./modules/correos/CorreosModule').then((m) => ({ default: m.CorreosModule })));
const VerificarCertificado = lazy(() => import('./modules/correos/VerificarCertificado'));
const ActaPrint = lazy(() => import('./modules/feedback/ActaPrint'));
const PublicSign = lazy(() => import('./modules/feedback/PublicSign'));
const SistemasApp = lazy(() => import('./modules/sistemas/SistemasApp'));

function ModuleFallback() {
  return (
    <div className="flex items-center justify-center py-24">
      <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600" />
    </div>
  );
}

function AppContent() {
  const { loading, user } = useAuth();
  const { can } = useModuleAccess(user?.role);

  // Initialize state from URL param if present
  const [activeModule, setActiveModule] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const moduleParam = params.get('module');
    return moduleParam || 'dashboard';
  });

  // VAF Analytics se abre desde un enlace directo, pero ya NO es público: muestra nombres y notas de personas, así que exige
  // sesión. La base entrega solo lo que la persona puede ver (el administrador, todo).
  if (activeModule === 'vaf-analytics' && !isSystemsKey(user?.role)) {
    if (loading) {
      return (
        <div className="min-h-screen bg-gray-100 flex items-center justify-center">
          <div className="text-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
            <p className="text-gray-600">Cargando...</p>
          </div>
        </div>
      );
    }
    if (!user) return <LoginPage />;
    return (
      <Suspense fallback={<ModuleFallback />}>
        <VafAnalyticsModule publicMode={false} />
      </Suspense>
    );
  }

  // Firma pública de la persona evaluada (llega por el QR del acta, sin sesión): antes del control de acceso.
  if (activeModule === 'firmar') {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <PublicSign />
      </Suspense>
    );
  }

  // Verificación pública de un certificado de firma (QR del PDF): sin sesión.
  if (activeModule === 'verificar') {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <VerificarCertificado />
      </Suspense>
    );
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-100 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
          <p className="text-gray-600">Cargando...</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  // Rol Sistemas: su propia consola con el módulo de copias de seguridad y nada más (también se refuerza en la función y la base).
  if (isSystemsKey(user.role)) {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <SistemasApp />
      </Suspense>
    );
  }

  // Informes PDF del evaluador (individual y grupal), sin menú lateral
  if (activeModule === 'print-report') {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <PrintReportModule />
      </Suspense>
    );
  }

  // Acta de retroalimentación en tamaño carta para guardar como PDF, sin menú lateral
  if (activeModule === 'acta-print') {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <ActaPrint />
      </Suspense>
    );
  }

  // Standalone view for Technical Report (no sidebar)
  if (activeModule === 'technical-report') {
    return (
      <Suspense fallback={<ModuleFallback />}>
        <TechnicalReportViewer />
      </Suspense>
    );
  }

  return (
    <Layout activeModule={activeModule} onModuleChange={setActiveModule}>
      <Suspense fallback={<ModuleFallback />}>
        {activeModule === 'dashboard' && <DashboardModule />}
        {activeModule === 'evaluations' && isAdminKey(user.role) && (
          // show admin/manager view when role is admin or manager-like
          (user && (() => {
            const lower = (user.role || '').toString().toLowerCase();
            const managerKeywords = ['director', 'programa', 'lider', 'vaf', 'proceso', 'rectoria', 'vicerectoria', 'jefe'];
            // "colaborador_vaf" contiene "vaf" pero es un evaluado/evaluador de base: no es jefe.
            const isManager = managerKeywords.some(k => lower.includes(k)) && !lower.includes('colaborador');
            return (user.role === 'admin' || isManager) ? <EvaluationsManagement onNavigate={setActiveModule} /> : <EvaluationsModule onNavigate={setActiveModule} />;
          })())
        )}
        {activeModule === 'feedback' && <FeedbackModule />}
        {activeModule === 'plan-mejora' && <PlanMejoraModule />}
        {activeModule === 'correos' && can('correos') && <CorreosModule />}
        {activeModule === 'supervision-planes' && can('supervision-planes') && <SupervisionPlanesModule />}
        {activeModule === 'results' && can('results') && <ResultsModule />}
        {activeModule === 'reports' && can('reports') && <ReportsManagement />}
        {activeModule === 'export' && can('export') && <ExportModule />}
        {activeModule === 'my-self-evaluations' && can('my-self-evaluations') && <MySelfEvaluationsModule onNavigate={setActiveModule} />}
        {activeModule === 'self-report' && can('self-report') && <PrismaReport />}
        {activeModule === 'my-collaborators' && can('my-collaborators') && <MyCollaboratorsModule />}
        {activeModule === 'guide' && <UserGuideModule />}
        {activeModule === 'admin' && can('admin') && <AdminModule />}
        {activeModule === 'collaborators' && <MyCollaboratorsModule />}
      </Suspense>
    </Layout>
  );
}

function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  );
}

export default App;
