// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskFormDialog } from "./TaskFormDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const updateTask = vi.fn();
const createTaskWithDetails = vi.fn();
const importTaskFromIssue = vi.fn();

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api")>();
  return {
    ...actual,
    updateTask: (...args: unknown[]) => updateTask(...args),
    createTaskWithDetails: (...args: unknown[]) => createTaskWithDetails(...args),
    importTaskFromIssue: (...args: unknown[]) => importTaskFromIssue(...args),
  };
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("TaskFormDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.body.querySelectorAll("form").forEach((el) => el.remove());
    vi.resetAllMocks();
  });

  function mount(
    props: Partial<Parameters<typeof TaskFormDialog>[0]> = {},
  ) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        createElement(TaskFormDialog, {
          open: true,
          mode: "edit",
          initial: {
            id: "my-task",
            directory: "tasks",
            goal: "Ship it",
            checkout: { branch: "feature/task", base: "main" },
          },
          onClose: () => {},
          onSaved: () => {},
          ...props,
        }),
      );
    });
  }

  it("shows a read-only checkout field and note for object checkout", () => {
    mount();
    const portal = document.body;
    const checkout = portal.querySelector<HTMLInputElement>(
      'input[placeholder="../path/to/repo"]',
    );
    expect(checkout?.readOnly).toBe(true);
    expect(checkout?.value).toBe("feature/task (from main)");
    expect(portal.textContent).toContain("Worktree checkout");
    expect(portal.querySelector('[data-testid="task-form-object-checkout-note"]')).not.toBeNull();
  });

  it("omits checkout from PUT when object checkout is locked", async () => {
    updateTask.mockResolvedValue({
      ok: true,
      task: { id: "my-task", path: "tasks/my-task.task.yaml", goal: "Updated" },
    });
    mount();
    const form = document.body.querySelector("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.requestSubmit();
    });
    await flush();
    expect(updateTask).toHaveBeenCalledOnce();
    const body = updateTask.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.goal).toBe("Ship it");
    expect(body).not.toHaveProperty("checkout");
  });
});