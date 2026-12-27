import type { ApprovalRequest } from "@runfold/agent-core";

export function ApprovalCard({
  request,
  onRespond,
}: {
  request: ApprovalRequest;
  onRespond: (requestId: string, approved: boolean) => void;
}) {
  return (
    <div className="approval-card">
      <div className="approval-title">需要审批</div>
      <div className="approval-summary">{request.summary}</div>
      {request.reason && <div className="approval-reason">{request.reason}</div>}
      <details className="tool-details">
        <summary>查看参数</summary>
        <pre>{JSON.stringify(request.arguments, null, 2)}</pre>
      </details>
      {request.preview && <pre className="approval-preview">{request.preview}</pre>}
      <div className="approval-actions">
        <button className="btn primary" onClick={() => onRespond(request.id, true)}>
          允许
        </button>
        <button className="btn secondary" onClick={() => onRespond(request.id, false)}>
          拒绝
        </button>
      </div>
    </div>
  );
}
