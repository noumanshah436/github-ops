import { Navigate } from "react-router-dom";

import { Loading } from "../components/common";
import { useTokens } from "../hooks/useTokens";
import { lastRepo } from "../utils/repo";

// Reopen the last repository's pull requests; otherwise show the repository list.
export function HomePage() {
  const { tokens, loading } = useTokens();
  if (loading) return <Loading />;
  if (!tokens?.create || tokens.create.error) return <Navigate to="/tokens" replace />;
  const last = lastRepo();
  return <Navigate to={last ? `/${last}/pulls` : "/repositories"} replace />;
}
