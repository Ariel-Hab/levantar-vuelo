# Los comandos de sistema (kubectl, docker) pasan por un doble que los anota
Application.put_env(:lab, :shell, Lab.FakeShell)
Application.put_env(:lab, :target, "http://principal.test")
Application.put_env(:lab, :dr_target, "http://contingencia.test")
ExUnit.start()
