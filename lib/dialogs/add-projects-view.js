module.exports = class AddProjectView {
  constructor() {
    this.element = document.createElement("div");
    this.element.id = "add-projects-view";

    this.icon = document.createElement("div");
    this.icon.classList.add("icon", "icon-large", "icon-telescope");
    this.element.appendChild(this.icon);

    this.description = document.createElement("div");
    this.description.classList.add("description");
    this.description.innerText = "No roots currently";
    this.element.appendChild(this.description);

    this.addProjectsButton = document.createElement("button");
    this.addProjectsButton.classList.add("btn", "btn-primary");
    this.addProjectsButton.innerText = "Add folders";
    this.addProjects = async () => {
      if (this.destroyed) return;
      const paths = await lumine.window.pickFolder();
      if (!this.destroyed && paths) lumine.project.setPaths(paths);
    };
    this.addProjectsButton.addEventListener("click", this.addProjects);
    this.element.appendChild(this.addProjectsButton);

    this.listProjectsButton = document.createElement("button");
    this.listProjectsButton.classList.add("btn");
    this.listProjectsButton.innerText = "List projects";
    this.listProjectsButton.style.display = "none";
    this.listProjectsButton.addEventListener("click", async ({ currentTarget }) => {
      const projectList = this.projectList;
      if (!projectList) return;
      const window = lumine.workspace.getWindowForElement(currentTarget);
      if (!window) return;
      try {
        await projectList.openPicker(window);
      } catch (error) {
        if (this.projectList === projectList) {
          lumine.notifications.addWarning("Unable to open the project picker.", {
            detail: error?.message ?? String(error),
            dismissable: true,
          });
        }
      }
    });
    this.element.appendChild(this.listProjectsButton);

    this.reopenProjectButton = document.createElement("button");
    this.reopenProjectButton.classList.add("btn");
    this.reopenProjectButton.innerText = "Reopen a project";
    this.reopenProjectButton.style.display = "none";
    this.reopenProjectButton.addEventListener("click", () => {
      if (this.recentList) {
        this.recentList.toggle();
      }
    });
    this.element.appendChild(this.reopenProjectButton);
  }

  getNavigableElements() {
    return [this.addProjectsButton, this.listProjectsButton, this.reopenProjectButton].filter(
      (button) => button.style.display !== "none" && !button.disabled,
    );
  }

  destroy() {
    this.destroyed = true;
    this.addProjectsButton.removeEventListener("click", this.addProjects);
    this.projectList = null;
    this.recentList = null;
  }

  clearSelection() {
    for (let button of this.getNavigableElements()) {
      button.classList.remove("selected");
    }
  }

  setProjectList(projectList) {
    this.projectList = projectList;
    this.listProjectsButton.style.display = projectList ? "" : "none";
    if (!projectList) {
      this.listProjectsButton.classList.remove("selected");
    }
  }

  setRecentList(recentList) {
    this.recentList = typeof recentList?.toggle === "function" ? recentList : null;
    this.reopenProjectButton.style.display = this.recentList ? "" : "none";
    if (!this.recentList) {
      this.reopenProjectButton.classList.remove("selected");
    }
  }
};
