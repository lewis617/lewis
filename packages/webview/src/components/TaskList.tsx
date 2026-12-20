import React, { useEffect, useRef, useState } from "react";
import { QueueChevronIcon } from "./HeaderIcons";
import type { Task, TaskStatus } from "../types";
import "../styles/TaskList.css";

interface TaskListProps {
  tasks: Task[];
  isCollapsed: boolean;
  onToggleCollapse: () => void;
}

const PassIcon = () => (
  <i
    className="codicon codicon-pass task-status-svg task-status-success"
    aria-hidden="true"
  />
);

const LoadingIcon = () => (
  <i
    className="codicon codicon-loading codicon-modifier-spin task-status-svg"
    aria-hidden="true"
  />
);

const PendingIcon = () => (
  <i
    className="codicon codicon-clock task-status-svg"
    aria-hidden="true"
  />
);

const getStatusIcon = (status: TaskStatus) => {
  switch (status) {
    case "completed":
      return (
        <div className="task-status">
          <PassIcon />
        </div>
      );
    case "in_progress":
      return (
        <div className="task-status">
          <LoadingIcon />
        </div>
      );
    case "pending":
    default:
      return (
        <div className="task-status">
          <PendingIcon />
        </div>
      );
  }
};

export const TaskList: React.FC<TaskListProps> = ({
  tasks,
  isCollapsed,
  onToggleCollapse,
}) => {
  const visibleTasks = tasks.filter((t) => t.status !== "deleted");
  const allCompleted =
    visibleTasks.length > 0 &&
    visibleTasks.every((t) => t.status === "completed");
  const itemsRef = useRef<HTMLDivElement>(null);
  const prevTasksRef = useRef<Task[]>(tasks);
  // 是否在当前展示期间观察到过未完成任务；用于区分“任务在眼前完成”与“加载时已全部完成”
  const hadIncompleteRef = useRef(false);
  // 当前这段「全部完成」的编号（0 = 现在不在计时段里）与它的自增源：宽限计时器
  // 按编号认「要收起的是不是这一段」，同一段里任务再怎么增减都不会重新冒出来。
  // 只在 effect 里写，渲染期只读。
  const streakSeqRef = useRef(0);
  const streakIdRef = useRef(0);
  // 已经跑完 5 秒宽限的那一段编号（0 = 还没有）。
  const [expiredStreakId, setExpiredStreakId] = useState(0);

  useEffect(() => {
    const prev = prevTasksRef.current;
    // 找到第一个状态变化或新增的 task
    let changedId: string | null = null;
    for (const t of tasks) {
      if (t.status === "deleted") continue;
      const old = prev.find((p) => p.id === t.id);
      if (!old || old.status !== t.status) {
        changedId = t.id;
        break;
      }
    }
    prevTasksRef.current = tasks;
    if (changedId && !isCollapsed && itemsRef.current) {
      const el = itemsRef.current.querySelector(
        `[data-task-id="${changedId}"]`,
      );
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [tasks, isCollapsed]);

  // 观察到任务从“存在未完成”变为“全部完成”时保留 5 秒再隐藏；
  // 加载或切换到已全部完成的会话时立即隐藏，避免先闪现再消失
  useEffect(() => {
    if (visibleTasks.length === 0) {
      hadIncompleteRef.current = false;
      streakIdRef.current = 0;
      return;
    }
    if (!allCompleted) {
      hadIncompleteRef.current = true;
      streakIdRef.current = 0;
      return;
    }
    // 一上来就全部完成（加载 / 切会话）：不宽限，直接隐藏（见下面的派生式）。
    if (!hadIncompleteRef.current) return;
    if (streakIdRef.current === 0) {
      streakSeqRef.current += 1;
      streakIdRef.current = streakSeqRef.current;
    }
    const streakId = streakIdRef.current;
    const timer = setTimeout(() => setExpiredStreakId(streakId), 5000);
    return () => clearTimeout(timer);
  }, [allCompleted, visibleTasks.length]);

  // 是否自动收起是**派生量**（不再是 effect 里来回改写的 state）：一上来就全部
  // 完成的会话恒收起；「眼前才完成」的那段先留 5 秒宽限，宽限跑完就一直收着 ——
  // 同一段里任务再怎么增减都不会重新冒出来（身份是这段开始时的 tasks）。
  const graceExpired =
    streakIdRef.current !== 0 && expiredStreakId === streakIdRef.current;
  const autoHidden =
    allCompleted && (!hadIncompleteRef.current || graceExpired);

  if (visibleTasks.length === 0 || autoHidden) {
    return null;
  }

  const total = visibleTasks.length;
  const completed = visibleTasks.filter((t) => t.status === "completed").length;
  const inProgress = visibleTasks.filter(
    (t) => t.status === "in_progress",
  ).length;
  const pending = visibleTasks.filter((t) => t.status === "pending").length;

  // 状态 class 对齐 desktop .task-list-stat-dot.is-succeeded/is-running/is-pending，
  // 供桌面端 host-desktop.css 覆盖为 desktop state 色（--lewis-state-succeeded/running/idle）。
  const stats = [
    {
      count: completed,
      label: "已完成",
      cls: "is-succeeded",
      color: "var(--lewis-testing-icon-passed, #73c991)",
    },
    {
      count: inProgress,
      label: "进行中",
      cls: "is-running",
      color: "var(--lewis-state-running, #75beff)",
    },
    {
      count: pending,
      label: "待执行",
      cls: "is-pending",
      color: "var(--lewis-icon-foreground, #cccccc)",
    },
  ];

  return (
    <div className="task-list-inline" data-testid="task-list">
      <div
        className="task-list-plan-row"
        onClick={onToggleCollapse}
        aria-label={isCollapsed ? "展开任务列表" : "折叠任务列表"}
      >
        <div className="task-list-plan-left">
          <QueueChevronIcon
            className={`task-list-chevron${isCollapsed ? "" : " expanded"}`}
          />
          <span className="task-list-title">任务列表 ({total})</span>
        </div>
        <div className="task-list-stats">
          {stats.map((s) => (
            <div key={s.label} className="task-list-stat">
              <span
                className={`task-list-stat-dot ${s.cls}`}
                style={{ backgroundColor: s.color }}
              />
              <span className="task-list-stat-text">
                {s.label} {s.count}
              </span>
            </div>
          ))}
        </div>
      </div>
      {!isCollapsed && (
        <div className="task-list-items" ref={itemsRef}>
          {visibleTasks.map((task) => (
            <div key={task.id} className="task-row" data-task-id={task.id}>
              {getStatusIcon(task.status)}
              <div className="task-content">
                <div className={`task-title ${task.status}`}>
                  #{task.id} {task.subject}
                </div>
                {task.blockedBy && task.blockedBy.length > 0 && (
                  <div className="task-dep">
                    依赖 {task.blockedBy.map((id) => `#${id}`).join("、")}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
