// Every test here passes: what is wrong is on the page, for the layout check.
describe("UI", () => {
  beforeEach(() => {
    cy.viewport(1280, 800);
  });

  it("ends on a page with faults", () => {
    cy.visit("app/ui-faults.html");
    cy.contains("Save order");
  });

  it("ends on the same page again", () => {
    cy.visit("app/ui-faults.html");
    cy.contains("Pay now");
  });

  it("ends on a page without faults", () => {
    cy.visit("app/ui-ok.html");
    cy.contains("Fades in");
  });

  it("opens no page", () => {
    expect(1).to.equal(1);
  });
});

describe("UI after a check", { testIsolation: false }, () => {
  it("scrolls and starts an animation", () => {
    cy.viewport(1280, 800);
    cy.visit("app/ui-faults.html");
    cy.scrollTo(0, 300);
    cy.window().then((win) => {
      win.scrolls = 0;
      win.addEventListener("scroll", () => win.scrolls++);
    });
  });

  it("finds the page as it was", () => {
    cy.window().should((win) => {
      expect(win.scrollY).to.equal(300);
      const pay = win.document.getElementById("passes-under").getAnimations()[0];
      expect(["running", "finished"]).to.include(pay.playState);
    });
  });
});
